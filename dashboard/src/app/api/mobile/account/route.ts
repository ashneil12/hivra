export const runtime = "nodejs";

// Each instance teardown is a real Proxmox/Hetzner destroy through the
// existing DELETE handler; give the whole account sweep the same budget the
// web deletion path gets.
export const maxDuration = 300;

import { NextRequest } from "next/server";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { z } from "zod";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
// The EXISTING per-instance deletion path — the route handler owns every
// teardown guard (zombie-VM refusal, released-handle short-circuits, DNS
// cleanup, VMID release). We invoke it directly rather than reimplementing
// any of it; Clerk's auth() inside resolves from this request's ambient
// context, so ownership checks run exactly as they do for the web client.
import { DELETE as deleteInstanceRoute } from "@/app/api/instances/[id]/route";
// The sweep marker tells the instance handler that these agents are removed
// together, so a Hetzner server they share is destroyed once, not refused.
import { attachAccountSweep, createAccountSweep } from "@/lib/services/account-sweep-scope";

/**
 * DELETE /api/mobile/account — in-app account deletion (iOS Phase 2; App
 * Store guideline 5.1.1(v) requires it once the app offers sign-up).
 *
 * Guard-rails:
 *   - Explicit confirm token in the body (the app shows the type-to-confirm
 *     screen); no token, no deletion.
 *   - Instances are torn down FIRST via the existing DELETE
 *     /api/instances/[id] path. If ANY teardown fails, the Clerk user is NOT
 *     deleted and the response lists what failed — never strand live VMs
 *     billing against a deleted account. The operation is idempotent: retry
 *     after a partial failure re-runs only what's left.
 *   - Clerk deleteUser runs last, after device tokens are removed.
 *
 * Apple-sub note for the app's UI (Apple's standard pattern): deleting the
 * account does NOT cancel an App Store subscription — the user must cancel in
 * iOS Settings. Echoed in the response so the app can render the reminder.
 */

const LOG_SOURCE = "mobile-account";
const ROUTE = "/api/mobile/account";

// NOTE: not exported — Next.js route modules may only export handlers/config.
const ACCOUNT_DELETE_CONFIRM_TOKEN = "DELETE_MY_ACCOUNT";

const DeleteAccountSchema = z.object({
  confirm: z.string(),
});

interface InstanceIdRow {
  id: string;
  name: string | null;
}

async function handleDELETE(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 500);

    const json = await request.json().catch(() => null);
    const parsed = DeleteAccountSchema.safeParse(json);
    if (!parsed.success || parsed.data.confirm !== ACCOUNT_DELETE_CONFIRM_TOKEN) {
      return apiError(
        `Confirm deletion by sending { "confirm": "${ACCOUNT_DELETE_CONFIRM_TOKEN}" }.`,
        400,
        undefined,
        { failureType: "account_delete_confirmation_required" },
        {
          source: LOG_SOURCE,
          route: ROUTE,
          failureType: "account_delete_confirmation_required",
          userId,
        }
      );
    }

    // Only rows terminal on both signals are excluded. A mismatched or NULL
    // lifecycle may still own a runtime and must reach verified teardown.
    const [
      { data: instanceRows, error: listError },
      { data: computers, error: computerError },
    ] = await Promise.all([
      supabaseAdmin
        .from("hermes_instances")
        .select("id, name")
        .eq("user_id", userId)
        .or("status.neq.deleted,lifecycle_state.neq.deleted,status.is.null,lifecycle_state.is.null")
        .returns<InstanceIdRow[]>(),
      supabaseAdmin
        .from("hivra_agents")
        .select("id")
        .eq("user_id", userId)
        .neq("status", "deleted"),
    ]);
    if (listError) {
      return apiError("Failed to load your agents", 500, listError, undefined, {
        source: LOG_SOURCE,
        route: ROUTE,
        failureType: "account_delete_instance_list_failed",
        userId,
      });
    }
    if (computerError) return apiError("Failed to check your computers", 503);
    if (computers?.length) return apiError("Remove your computers through their verified Delete action before closing your account.", 409);

    const deletedInstances: string[] = [];
    const failedInstances: Array<{ id: string; status: number }> = [];
    const sweep = createAccountSweep(userId, (instanceRows ?? []).map((row) => row.id));

    for (const instance of instanceRows ?? []) {
      try {
        // The [id] DELETE requires the typed-id confirmation in its body —
        // supply it exactly as the web's type-to-confirm modal does.
        const deleteRequest = new NextRequest(
          `http://mobile.internal/api/instances/${instance.id}`,
          {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ confirmation: instance.id }),
          }
        );
        attachAccountSweep(deleteRequest, sweep);
        const response = await deleteInstanceRoute(deleteRequest, {
          params: Promise.resolve({ id: instance.id }),
        });
        if (response.ok) {
          deletedInstances.push(instance.id);
        } else {
          failedInstances.push({ id: instance.id, status: response.status });
        }
      } catch (err) {
        failedInstances.push({ id: instance.id, status: 500 });
        log.error("account deletion: instance teardown threw", err, {
          source: LOG_SOURCE,
          route: ROUTE,
          failureType: "account_delete_instance_teardown_failed",
          userId,
          instanceId: instance.id,
        });
      }
    }

    if (failedInstances.length > 0) {
      // Refuse to delete the account while any agent teardown failed — the
      // existing per-instance guards refuse precisely when a live VM might be
      // left behind, and deleting the Clerk user now would orphan it.
      return apiError(
        deletedInstances.length > 0
          ? "Some agents were deleted. Account deletion could not finish. Retry or contact support."
          : "Some of your agents could not be removed. Retry or contact support.",
        502,
        { failedInstances },
        {
          failureType: "account_delete_instances_failed",
          deletedInstances,
          failedInstanceIds: failedInstances.map((f) => f.id),
        },
        {
          source: LOG_SOURCE,
          route: ROUTE,
          failureType: "account_delete_instances_failed",
          userId,
        }
      );
    }

    const cleanupNow = new Date().toISOString();
    // Revoke Managed Venice proxy keys and active remote-desktop sessions BEFORE
    // deleting the Clerk user so live credentials are never orphaned on DB error.
    const proxyRevokeRes = await supabaseAdmin
      .from("managed_venice_proxy_keys")
      .update({ status: "revoked", updated_at: cleanupNow })
      .eq("user_id", userId)
      .neq("status", "revoked");
    if (proxyRevokeRes?.error) {
      return apiError("Could not revoke API proxy keys during account deletion. Please retry.", 500, {
        failureType: "account_delete_proxy_keys_revoke_failed",
      });
    }
    const rdRevokeRes = await supabaseAdmin
      .from("hivra_remote_desktop_sessions")
      .update({ revoked_at: cleanupNow })
      .eq("user_id", userId)
      .is("revoked_at", null);
    if (rdRevokeRes?.error) {
      return apiError("Could not revoke remote desktop sessions during account deletion. Please retry.", 500, {
        failureType: "account_delete_rd_sessions_revoke_failed",
      });
    }
    const cliRevokeRes = await supabaseAdmin
      .from("hivra_cli_tokens")
      .update({ revoked_at: cleanupNow })
      .eq("user_id", userId)
      .is("revoked_at", null);
    if (cliRevokeRes?.error) {
      return apiError("Could not revoke CLI tokens during account deletion. Please retry.", 500, {
        failureType: "account_delete_cli_tokens_revoke_failed",
      });
    }
    const hostRevokeRes = await supabaseAdmin
      .from("hivra_host_nodes")
      .update({ status: "revoked", updated_at: cleanupNow })
      .eq("user_id", userId)
      .neq("status", "revoked");
    if (hostRevokeRes?.error) {
      return apiError("Could not revoke paired host nodes during account deletion. Please retry.", 500, {
        failureType: "account_delete_host_nodes_revoke_failed",
      });
    }
    for (const cleanupTable of [
      "hivra_cli_auth_sessions",
      "mcp_oauth_codes",
      "hivra_fleet_secrets",
      "external_secret_vaults",
      "web_push_subscriptions",
      "hivra_fleet_model_accounts",
      "user_api_keys",
      "user_memory",
      "apple_iap_account_tokens",
      "device_tokens",
    ] as const) {
      const delRes = await supabaseAdmin
        .from(cleanupTable)
        .delete()
        .eq("user_id", userId);
      if (delRes?.error) {
        log.warn(`account deletion: ${cleanupTable} cleanup failed (continuing)`, {
          source: LOG_SOURCE,
          route: ROUTE,
          failureType: `account_delete_${cleanupTable}_failed`,
          userId,
          errorMessage: delRes.error.message,
        });
      }
    }

    // Clerk user last — after this the session is gone and nothing below the
    // response can be retried under the same identity.
    const clerk = await clerkClient();
    await clerk.users.deleteUser(userId);

    log.info("mobile account deleted", {
      source: LOG_SOURCE,
      route: ROUTE,
      userId,
      deletedInstanceCount: deletedInstances.length,
    });

    return apiSuccess({
      accountDeleted: true,
      deletedInstances,
      deletedInstanceCount: deletedInstances.length,
      // Apple's standard pattern: account deletion never cancels App Store
      // billing — the app surfaces this line verbatim.
      note: "If you subscribed through the App Store, cancel the subscription in your iOS Settings — deleting your account does not stop Apple billing.",
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function DELETE(request: NextRequest) {
  const res = await handleDELETE(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
