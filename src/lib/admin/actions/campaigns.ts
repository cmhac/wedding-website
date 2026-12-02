"use server";

import type { SupabaseClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { MESSAGE_TYPE_KEYS, type Audience } from "@/lib/campaigns/audience";
import { textSendWarning } from "@/lib/campaigns/send-window";
import { previewTextCost } from "@/lib/campaigns/text-cost";
import { getSmsState, isSmsConfigured } from "@/lib/sms/state";
import { audienceFromForm } from "../audience-form";
import { formatPacific, pacificLocalToIso } from "../time";
import { runAdminAction, type ActionResult } from "./shared";
import { siteUrl as publicSiteUrl } from "@/lib/site/url";

const CAMPAIGNS_PATH = "/admin/campaigns";
const EDITABLE = ["draft", "scheduled"];

type Options = { supabase?: SupabaseClient; now?: Date };

export type PreviewData = {
  /** `addresses` is how many emails the household will get (one per address). */
  willSend: { householdId: string; name: string; addresses: number }[];
  skipped: { householdId: string; name: string; reason: string }[];
  /** Households this campaign cannot reach: no email and no opted-in number (post only). */
  unreachable?: number;
  /** A warning when a text would go out outside texting hours; never blocks the send. */
  sendWarning?: string | null;
  /** Present only for a text or both campaign while texting is configured. */
  texts?: {
    /** Numbers whose consent was recorded by staff or the import rather than the guest. */
    preConsented?: number;
    /** Segments one text takes, and the totals for this send; null when the type has no text. */
    segmentsPerText?: number | null;
    totalSegments?: number | null;
    /** Minutes to send every text at the dispatcher's pace. */
    minutes?: number | null;
    /** True when texting is configured but switched off: every text will be skipped. */
    switchedOff: boolean;
    /** `texts` is how many texts the household will get (one per opted-in number). */
    willText: { householdId: string; name: string; texts: number }[];
    /** Why a number or household will not be texted: not_opted_in, declined or no_phone. */
    notTexted: { householdId: string; name: string; reason: string }[];
  };
};

const NAME_MESSAGE = "Enter a name for this campaign.";
const TYPE_MESSAGE = "Choose a message type.";

/** The fields every campaign action reads, with the audience built from them. */
function withAudience(
  value: Record<string, unknown>,
  ctx: z.RefinementCtx,
): { audience: Audience } | typeof z.NEVER {
  const fd = new FormData();
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") fd.append(key, entry);
  }
  const result = audienceFromForm(fd);
  if (!result.ok) {
    ctx.addIssue({
      code: "custom",
      path: ["audience"],
      message: result.message,
    });
    return z.NEVER;
  }
  return { audience: result.audience };
}

const previewSchema = z
  .looseObject({
    message_type_key: z.enum(MESSAGE_TYPE_KEYS, TYPE_MESSAGE),
    channel: z.enum(["email", "text", "both"]).optional(),
    scheduled_for: z.string().trim().optional(),
  })
  .transform((value, ctx) => {
    const box = withAudience(value, ctx);
    return box === z.NEVER
      ? z.NEVER
      : {
          messageType: value.message_type_key,
          audience: box.audience,
          channel: value.channel,
          scheduledFor: value.scheduled_for,
        };
  });

function saveSchema(now: Date) {
  return z
    .looseObject({
      id: z.guid().optional(),
      name: z.string().trim().min(1, NAME_MESSAGE),
      message_type_key: z.enum(MESSAGE_TYPE_KEYS, TYPE_MESSAGE),
      intent: z.enum(["draft", "schedule"]).default("draft"),
      scheduled_for: z.string().trim().default(""),
      channel: z.enum(["email", "text", "both"]).optional(),
    })
    .transform((value, ctx) => {
      const box = withAudience(value, ctx);
      const converted = pacificLocalToIso(value.scheduled_for);
      let scheduledFor: string | null = null;
      if (converted !== null && typeof converted === "object") {
        ctx.addIssue({
          code: "custom",
          path: ["scheduled_for"],
          message: converted.error,
        });
      } else if (value.intent === "schedule") {
        if (converted === null) {
          ctx.addIssue({
            code: "custom",
            path: ["scheduled_for"],
            message: "Choose when to send it.",
          });
        } else if (new Date(converted).getTime() <= now.getTime()) {
          ctx.addIssue({
            code: "custom",
            path: ["scheduled_for"],
            message: "Choose a time in the future.",
          });
        } else {
          scheduledFor = converted;
        }
      }
      if (box === z.NEVER) return z.NEVER;
      return {
        id: value.id,
        name: value.name,
        messageType: value.message_type_key,
        audience: box.audience,
        intent: value.intent,
        scheduledFor,
        channel: value.channel,
      };
    });
}

const cancelSchema = z.object({ id: z.guid() });

/** An audience problem is the whole message, not the generic one. */
function plainAudienceMessage<T>(result: ActionResult<T>): ActionResult<T> {
  if (!result.ok && result.fieldErrors?.audience) {
    return { ...result, message: result.fieldErrors.audience };
  }
  return result;
}

/** Who a campaign would reach and who is skipped. Saves nothing. */
export async function previewAudience(
  _previous: ActionResult<PreviewData> | null,
  formData: FormData,
  options: Options = {},
): Promise<ActionResult<PreviewData>> {
  return plainAudienceMessage(
    await runAdminAction(
      previewSchema,
      formData,
      async ({ input, supabase }) => {
        const { data, error } = await supabase.rpc("resolve_audience", {
          filter: input.audience,
          message_type_key: input.messageType,
        });
        if (error) return { error };
        const rows = (data ?? []) as Array<{
          household_id: string;
          display_name: string;
          deliverable: boolean;
          skip_reason: string | null;
        }>;
        const ids = rows
          .filter((r) => r.deliverable)
          .map((r) => r.household_id);
        const counts = new Map<string, number>();
        if (ids.length > 0) {
          const contacts = await supabase
            .from("household_contacts")
            .select("household_id")
            .eq("kind", "email")
            .in("household_id", ids);
          if (contacts.error) return { error: contacts.error };
          for (const c of (contacts.data ?? []) as { household_id: string }[]) {
            counts.set(c.household_id, (counts.get(c.household_id) ?? 0) + 1);
          }
        }
        const preview: PreviewData = {
          willSend: [],
          skipped: [],
          unreachable: 0,
          sendWarning: null,
        };
        for (const row of rows) {
          if (row.deliverable) {
            preview.willSend.push({
              householdId: row.household_id,
              name: row.display_name,
              addresses: counts.get(row.household_id) ?? 0,
            });
          } else {
            preview.skipped.push({
              householdId: row.household_id,
              name: row.display_name,
              reason: row.skip_reason ?? "other",
            });
          }
        }
        if (input.channel && input.channel !== "email" && isSmsConfigured()) {
          const state = await getSmsState();
          // A household is eligible for text when it is only out of the email
          // audience for lack of an address; other reasons keep it out.
          const eligible = rows.filter(
            (r) => r.deliverable || r.skip_reason === "no_email",
          );
          const phones = new Map<string, string[]>();
          let preConsented = 0;
          if (eligible.length > 0) {
            const found = await supabase
              .from("household_contacts")
              .select("household_id, sms_consent, sms_consent_source")
              .eq("kind", "phone")
              .in(
                "household_id",
                eligible.map((r) => r.household_id),
              );
            if (found.error) return { error: found.error };
            for (const p of (found.data ?? []) as {
              household_id: string;
              sms_consent: string;
              sms_consent_source: string | null;
            }[]) {
              const list = phones.get(p.household_id) ?? [];
              list.push(p.sms_consent);
              phones.set(p.household_id, list);
              if (
                p.sms_consent === "opted_in" &&
                (p.sms_consent_source === "staff" ||
                  p.sms_consent_source === "import")
              ) {
                preConsented++;
              }
            }
          }
          const texts: NonNullable<PreviewData["texts"]> = {
            switchedOff: !state.enabled,
            preConsented,
            segmentsPerText: null,
            totalSegments: null,
            minutes: null,
            willText: [],
            notTexted: [],
          };
          for (const row of eligible) {
            const consents = phones.get(row.household_id) ?? [];
            const opted = consents.filter((c) => c === "opted_in").length;
            if (state.enabled && opted > 0) {
              texts.willText.push({
                householdId: row.household_id,
                name: row.display_name,
                texts: opted,
              });
            }
            if (consents.length === 0) {
              texts.notTexted.push({
                householdId: row.household_id,
                name: row.display_name,
                reason: "no_phone",
              });
            }
            for (const c of consents) {
              if (c === "opted_in") continue;
              texts.notTexted.push({
                householdId: row.household_id,
                name: row.display_name,
                reason: c === "declined" ? "declined" : "not_opted_in",
              });
            }
          }
          const total = texts.willText.reduce((n, r) => n + r.texts, 0);
          const cost = previewTextCost(
            input.messageType,
            total,
            publicSiteUrl(),
          );
          if (cost) {
            texts.segmentsPerText = cost.segmentsPerText;
            texts.totalSegments = cost.totalSegments;
            texts.minutes = cost.minutes;
          }
          preview.texts = texts;
          // Households reached by neither channel: no email and no opted-in number.
          preview.unreachable = rows.filter(
            (r) =>
              r.skip_reason === "no_email" &&
              !(phones.get(r.household_id) ?? []).includes("opted_in"),
          ).length;
        } else {
          preview.unreachable = rows.filter(
            (r) => r.skip_reason === "no_email",
          ).length;
        }
        if (input.channel && input.channel !== "email") {
          const scheduled = pacificLocalToIso(input.scheduledFor ?? "");
          const when =
            typeof scheduled === "string"
              ? new Date(scheduled)
              : (options.now ?? new Date());
          preview.sendWarning = textSendWarning(when);
        }
        return { data: preview };
      },
      { supabase: options.supabase },
    ),
  );
}

/** Saves a draft or scheduled campaign; only while it is a draft or scheduled. */
export async function saveCampaign(
  _previous: ActionResult<{ id: string; message: string }> | null,
  formData: FormData,
  options: Options = {},
): Promise<ActionResult<{ id: string; message: string }>> {
  return plainAudienceMessage(
    await runAdminAction(
      saveSchema(options.now ?? new Date()),
      formData,
      async ({ input, supabase }) => {
        const status = input.intent === "schedule" ? "scheduled" : "draft";
        const fields = {
          name: input.name,
          message_type_key: input.messageType,
          audience: input.audience,
          scheduled_for: input.scheduledFor,
          // The channel is saved only while texting is configured; otherwise
          // a campaign is always email (the database default).
          ...(input.channel && isSmsConfigured()
            ? { channel: input.channel }
            : {}),
        };

        if (!input.id) {
          const id = crypto.randomUUID();
          const { error } = await supabase
            .from("campaigns")
            .insert({ id, ...fields, status });
          if (error) return { error };
          revalidatePath(CAMPAIGNS_PATH);
          redirect(`${CAMPAIGNS_PATH}?tab=edit&id=${id}&saved=1`);
        }

        const id = input.id as string;
        const existing = await supabase
          .from("campaigns")
          .select("status")
          .eq("id", id)
          .maybeSingle();
        if (existing.error) return { error: existing.error };
        if (!existing.data) return { error: { message: "not_found" } };
        const current = existing.data.status as string;
        if (!EDITABLE.includes(current)) {
          return { error: { message: "campaign_locked" } };
        }
        // A scheduled campaign cannot go back to a draft; cancel it instead.
        if (current === "scheduled" && status === "draft") {
          return { error: { message: "invalid_status_transition" } };
        }
        const { error } = await supabase
          .from("campaigns")
          .update(current === status ? fields : { ...fields, status })
          .eq("id", id);
        return {
          error,
          revalidate: [CAMPAIGNS_PATH],
          data: {
            id,
            message:
              status === "scheduled" && input.scheduledFor
                ? `Scheduled for ${formatPacific(input.scheduledFor)}.`
                : "Saved as a draft.",
          },
        };
      },
      { supabase: options.supabase },
    ),
  );
}

/** Cancels a draft or scheduled campaign (the page asks first). */
export async function cancelCampaign(
  _previous: ActionResult | null,
  formData: FormData,
  options: Options = {},
): Promise<ActionResult> {
  return runAdminAction(
    cancelSchema,
    formData,
    async ({ input, supabase }) => {
      const existing = await supabase
        .from("campaigns")
        .select("status")
        .eq("id", input.id)
        .maybeSingle();
      if (existing.error) return { error: existing.error };
      if (!existing.data) return { error: { message: "not_found" } };
      if (!EDITABLE.includes(existing.data.status as string)) {
        return { error: { message: "invalid_status_transition" } };
      }
      const { error } = await supabase
        .from("campaigns")
        .update({ status: "cancelled" })
        .eq("id", input.id);
      return { error, revalidate: [CAMPAIGNS_PATH] };
    },
    { supabase: options.supabase },
  );
}
