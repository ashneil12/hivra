import { NextRequest } from "next/server";
import { createHmac } from "crypto";

import { apiError, apiSuccess } from "@/lib/api-response";
import { verifyBearerHeader } from "@/lib/bearer-auth";
import { buildColdStorageInstallScriptOrExit } from "@/lib/cold-storage-ssh";
import { redactSensitiveCommandOutput } from "@/lib/command-output-redaction";
import { recordCronHeartbeat } from "@/lib/cron-heartbeat";
import { log } from "@/lib/logger";
import { reportOpsEvent } from "@/lib/ops-events";
import { buildReconcileMirrorsScript } from "@/lib/services/restic-mirror-reconcile";
import {
  buildRestoreDrillScript,
  parseRestoreDrillResult,
} from "@/lib/services/restic-restore-drill";
import {
  resolveProxmoxHostEnv,
  runProxmoxHostScript,
} from "@/lib/services/proxmox-instance-service";
import { supabaseAdmin } from "@/lib/supabase";

export const dynamic = "force-dynamic";
export const maxDuration = 800;

// The per-instance restic host script must finish (and be reaped) inside the
// Vercel function budget. maxDuration is 800s; Vercel SIGTERMs at that wall, so
// the host-script timeout must sit safely BELOW it or a long backup gets
// truncated mid-flight with no signal (previously this was 60*60*1000 = 1h,
// far above the 800s wall). Leave ~100s margin for the surrounding handler +
// response. Mirrors daily-vm-backups' HOST_BACKUP_TIMEOUT_MS.
const HOST_BACKUP_TIMEOUT_MS = 700_000;
const HOST_BACKUP_DEADLINE = `timeout --kill-after=10s ${HOST_BACKUP_TIMEOUT_MS / 1000 - 10}s`;

const LOG_SOURCE = "cron:daily-instance-backups";
const ROUTE = "/api/cron/daily-instance-backups";
const SAFE_INSTANCE_ID = /^[0-9a-f-]{36}$/i;
const SAFE_TIER = /^[a-z0-9_:-]+$/i;
const SAFE_HOST = /^[a-z0-9_-]+$/i;

// The per-host mirror reconcile (below) only lists dirs + rm's stale ones, so it
// finishes in seconds. Keep it well under the backup budget — it must never eat
// into a lane's time or block the actual backups.
const RECONCILE_TIMEOUT_MS = 120_000;

// Paid tiers eligible for per-instance granular backups (the reassurance feature).
const DEFAULT_TIERS = [
  "operator",
  "fleet",
  "command",
  "ws_cloud_pro",
  "ws_cloud_power",
  "credit_pro",
  "credit_power",
];

// backup-vm-restic.sh, base64-encoded. Shipped to and executed on the PVE host.
const RESTIC_BACKUP_SCRIPT_B64 = "IyEvdXNyL2Jpbi9lbnYgYmFzaAojIGJhY2t1cC12bS1yZXN0aWMuc2gg4oCUIGdyYW51bGFyIHBlci1pbnN0YW5jZSBkYXRhIGJhY2t1cCBmb3IgSGVybWVzT1MgdGVuYW50cy4KIwojIFJ1biBmcm9tIGEgUFZFIGhvc3QuIEFyZ3M6IDx2bWlkPiA8aW5zdGFuY2UtaWQ+IDx0aWVyPiBbZ3Vlc3QtaXBdIFstLWFwcGx5XQojCiMgVW5saWtlIGJhY2t1cC12bS1kYWlseS5zaCAod2hvbGUtVk0gdnpkdW1wKSwgdGhpcyBiYWNrcyB1cCBvbmx5IHRoZSB0ZW5hbnQncwojICpkYXRhKiB2b2x1bWVzIHdpdGggZmlsZS1sZXZlbCBncmFudWxhcml0eSwgc28gYSBzaW5nbGUgY2hhdC9maWxlIGlzIHJlc3RvcmFibGU6CiMgICAtIHdlYnVpLXN0YXRlICAgICAoL2hvbWUvaGVybWVzLy5oZXJtZXMpICBtaW51cyByZWdlbmVyYWJsZSBjYWNoZXMKIyAgIC0gd2VidWktd29ya3NwYWNlICgvd29ya3NwYWNlKQojIEl0IGRvZXMgTk9UIHNuYXBzaG90IHRoZSB3aG9sZSBkaXNrLCBzbyBpdCBuZWVkcyBubyBob3N0IFJBTSBoZWFkcm9vbSBhbmQgaXMKIyBpbW11bmUgdG8gdGhlIGxpdmUtdnpkdW1wIE9PTS9wcmVmbGlnaHQgZnJhZ2lsaXR5LgojCiMgRmxvdzogdGhlIGhvc3QgcmVhZHMgdGhlIGd1ZXN0J3MgRG9ja2VyIHZvbHVtZXMgdmlhIGBzdWRvIHJzeW5jYCBpbnRvIGEgcGVyLWluc3RhbmNlCiMgbWlycm9yLCB0aGVuIGByZXN0aWNgIGRlZHVwcytlbmNyeXB0cyB0aGUgbWlycm9yIHRvIHRoZSBIZXR6bmVyIFN0b3JhZ2UgQm94LgojIFRoZSBTdG9yYWdlIEJveCBTU0gga2V5IGxpdmVzIE9OTFkgb24gdGhlIFBWRSBob3N0IChpbnN0YWxsZWQgYnkgdGhlIGNhbGxlcikgYW5kIGlzCiMgbmV2ZXIgcGxhY2VkIG9uIGEgZ3Vlc3QgVk0g4oCUIHRlbmFudCBpc29sYXRpb24gaXMgcHJlc2VydmVkLgojCiMgcmVzdGljIHJlcG86IHNmdHA6Y29sZDpyZXN0aWMvPGluc3RhbmNlLWlkPiAgKG9uZSByZXBvIHBlciBpbnN0YW5jZSkKIyBSRVNUSUNfUEFTU1dPUkQgbXVzdCBiZSBwcm92aWRlZCBpbiB0aGUgZW52aXJvbm1lbnQgYnkgdGhlIGNhbGxlciAodGhlIGNyb24gcm91dGUKIyBkZXJpdmVzIGl0IHBlci1pbnN0YW5jZTogSE1BQyhIRVJNRVNfUkVTVElDX01BU1RFUl9LRVksIGluc3RhbmNlX2lkKSkuCiMKIyBEZWZhdWx0IGlzIGRyeS1ydW4uIFBhc3MgLS1hcHBseSB0byBleGVjdXRlLgoKc2V0IC1ldW8gcGlwZWZhaWwKCiMgPj4+IFZNSUQtYm91bmQgZ3Vlc3QgU1NIOiBpZGVudGljYWwgaW4gYmFja3VwLXZtLXJlc3RpYy5zaCwgYXJjaGl2ZS12bS1jb2xkLnNoIGFuZCByZXN0b3JlLXZtLWNvbGQuc2ggPj4+CiMgQmFzaCBtaXJyb3Igb2YgYnVpbGRIZXJtZXNWbWlkQm91bmRHdWVzdFNzaFByZWx1ZGUgKGRhc2hib2FyZC9zcmMvbGliL3Byb3htb3gvaGVybWVzLWd1ZXN0LXNzaC50cykuCiMgQSBndWVzdCBJUCBpcyBub3QgYW4gaWRlbnRpdHk6IGEgc3RhbGUgbmVpZ2hib3VyIGVudHJ5IG9yIGEgcmVjeWNsZWQgSVAgY2FuIHJvdXRlIGFuIFNTSCBjb25uZWN0aW9uIHRvCiMgYW5vdGhlciB0ZW5hbnQuIGF0dGVzdF9ndWVzdF9zc2hfcGluIHJ1bnMgYmVmb3JlIHRoZSBmaXJzdCBjb25uZWN0aW9uLiBJdCBjaGVja3MgdGhhdCBWTUlEIGlzIGEgcnVubmluZwojIFZNIGNvbmZpZ3VyZWQgd2l0aCBHVUVTVF9JUCwgdGhhdCBpdCBpcyBub3QgYSBIaXZyYSBjb21wdXRlciwgYW5kIHRoYXQgaXQgaGFzIGEgUUVNVSBHdWVzdCBBZ2VudCBjaGFubmVsLgojIEl0IHRoZW4gcmVhZHMgdGhlIGd1ZXN0J3MgRWQyNTUxOSBTU0ggaG9zdCBrZXkgdGhyb3VnaCB0aGUgYWdlbnQgKHRoZSBWTUlEJ3MgdmlydGlvIGNoYW5uZWwsIG5vdCB0aGUKIyBuZXR3b3JrKSBhbmQgcGlucyBldmVyeSBsYXRlciBjb25uZWN0aW9uIHRvIHRoYXQga2V5IGluIGEgcHJpdmF0ZSBrbm93bl9ob3N0cyBmaWxlLgojIElucHV0czogVk1JRCwgR1VFU1RfSVAsIFZNX1NTSF9LRVkuIE91dHB1dDogR1VFU1RfU1NIX1BJTl9PUFRTIChzc2ggb3B0aW9ucywgbm8gdGltZW91dCBvciBsb2cgbGV2ZWwpLgojIE9uIGZhaWx1cmUgaXQgcHJpbnRzIGEgIlZNSUQtYm91bmQgU1NIIHJlZnVzZWQ6IiBsaW5lIGFuZCByZXR1cm5zIDE7IHRoZSBjYWxsZXIgZXhpdHMgYmVmb3JlIGNvbnRhY3RpbmcgdGhlIGd1ZXN0LgpHVUVTVF9TU0hfSURFTlRJVFlfRElSPSIiCkdVRVNUX1NTSF9QSU5fT1BUUz0oKQpndWVzdF9zc2hfcmVmdXNlKCkgewogIHByaW50ZiAnVk1JRC1ib3VuZCBTU0ggcmVmdXNlZDogJXM7IG5vdGhpbmcgd2FzIHNlbnQgdG8gdGhlIGd1ZXN0XG4nICIkMSIgPiYyCn0KY2xlYW51cF9oaXZyYV9ndWVzdF9zc2hfaWRlbnRpdHkoKSB7CiAgY2FzZSAiJHtHVUVTVF9TU0hfSURFTlRJVFlfRElSOi19IiBpbgogICAgL3J1bi9oaXZyYS1ndWVzdC1zc2gtaWRlbnRpdHkuKikgcm0gLXJmIC0tICIkR1VFU1RfU1NIX0lERU5USVRZX0RJUiIgOzsKICAgICIiKSA7OwogICAgKikgcHJpbnRmICdyZWZ1c2luZyB0byByZW1vdmUgdW5leHBlY3RlZCBndWVzdCBpZGVudGl0eSBkaXJlY3RvcnlcbicgPiYyOyByZXR1cm4gMSA7OwogIGVzYWMKfQphdHRlc3RfZ3Vlc3Rfc3NoX3BpbigpIHsKICAjIGVycmV4aXQgaXMgc3VzcGVuZGVkIGluc2lkZSB0aGlzIGZ1bmN0aW9uIHdoZW4gaXQgcnVucyBhcyBhbiBpZi98fCBjb25kaXRpb24sCiAgIyBzbyBldmVyeSBjaGVjayByZXR1cm5zIGV4cGxpY2l0bHkuCiAgbG9jYWwgYXR0ZW1wdHM9IiQxIiBjb25maWcgY29uZl9pcCB0YWdzIGFnZW50IGF0dGVtcHQgdXA9MCBrZXlfanNvbiBrZXlfbGluZQogIGNhc2UgIiR7R1VFU1RfSVA6LX0iIGluCiAgICAiInwqWyEwLTkuXSopIGd1ZXN0X3NzaF9yZWZ1c2UgInRoZSBndWVzdCBpcCBpcyBub3QgYW4gSVB2NCBhZGRyZXNzIjsgcmV0dXJuIDEgOzsKICBlc2FjCiAgWyAtZiAiJHtWTV9TU0hfS0VZOi19IiBdIHx8IHsgZ3Vlc3Rfc3NoX3JlZnVzZSAidGhpcyBob3N0IGhhcyBubyBndWVzdCBTU0gga2V5IGF0ICR7Vk1fU1NIX0tFWTotKHVuc2V0KX0iOyByZXR1cm4gMTsgfQogIGNhc2UgIiR7Vk1JRDotfSIgaW4KICAgICIifCpbITAtOV0qKSBndWVzdF9zc2hfcmVmdXNlICJ0aGUgdm1pZCBpcyBub3QgYSBudW1iZXIiOyByZXR1cm4gMSA7OwogIGVzYWMKICBjb25maWc9IiQocW0gY29uZmlnICIkVk1JRCIgPC9kZXYvbnVsbCAyPi9kZXYvbnVsbCkiIFwKICAgIHx8IHsgZ3Vlc3Rfc3NoX3JlZnVzZSAiVk0gJFZNSUQgZG9lcyBub3QgZXhpc3Qgb24gdGhpcyBob3N0IjsgcmV0dXJuIDE7IH0KICBbICIkKHFtIHN0YXR1cyAiJFZNSUQiIDwvZGV2L251bGwgMj4vZGV2L251bGwgfCBhd2sgJ3twcmludCAkMn0nKSIgPSBydW5uaW5nIF0gXAogICAgfHwgeyBndWVzdF9zc2hfcmVmdXNlICJWTSAkVk1JRCBpcyBub3QgcnVubmluZyI7IHJldHVybiAxOyB9CiAgY29uZl9pcD0iJChwcmludGYgJyVzXG4nICIkY29uZmlnIiB8IGF3ayAnCiAgICAvXmlwY29uZmlnMDovICYmICFzZWVuIHsKICAgICAgc2VlbiA9IDEKICAgICAgbGluZSA9ICQwCiAgICAgIHN1YigvXmlwY29uZmlnMDpbIFx0XSovLCAiIiwgbGluZSkKICAgICAgbiA9IHNwbGl0KGxpbmUsIHBhcnRzLCAiLCIpCiAgICAgIGZvciAoaSA9IDE7IGkgPD0gbjsgaSsrKSB7CiAgICAgICAgaWYgKHN1YnN0cihwYXJ0c1tpXSwgMSwgMykgPT0gImlwPSIpIHsKICAgICAgICAgIHZhbHVlID0gc3Vic3RyKHBhcnRzW2ldLCA0KQogICAgICAgICAgaWYgKHZhbHVlIH4gL15bMC05Ll0rXC9bMC05XSskLykgeyBzdWIoL1wvWzAtOV0rJC8sICIiLCB2YWx1ZSk7IHByaW50IHZhbHVlIH0KICAgICAgICB9CiAgICAgIH0KICAgIH0nKSIKICBbICIkY29uZl9pcCIgPSAiJEdVRVNUX0lQIiBdIFwKICAgIHx8IHsgZ3Vlc3Rfc3NoX3JlZnVzZSAiVk0gJFZNSUQgaXMgY29uZmlndXJlZCB3aXRoIGlwICR7Y29uZl9pcDotbm9uZX0sIG5vdCAkR1VFU1RfSVAiOyByZXR1cm4gMTsgfQogIHRhZ3M9IiQocHJpbnRmICclc1xuJyAiJGNvbmZpZyIgfCBhd2sgJy9edGFnczovICYmICFzZWVuIHsgc2VlbiA9IDE7IGxpbmUgPSAkMDsgc3ViKC9edGFnczpbIFx0XSovLCAiIiwgbGluZSk7IGdzdWIoL1s7LCBdKy8sICI7IiwgbGluZSk7IHByaW50IGxpbmUgfScpIgogIGNhc2UgIjskdGFnczsiIGluCiAgICAqIjtoaXZyYS1iaW5kLSIqKSBndWVzdF9zc2hfcmVmdXNlICJWTSAkVk1JRCBpcyBhIEhpdnJhIGNvbXB1dGVyLCBub3QgYSBIZXJtZXMgaW5zdGFuY2UgVk0iOyByZXR1cm4gMSA7OwogIGVzYWMKICBhZ2VudD0iJChwcmludGYgJyVzXG4nICIkY29uZmlnIiB8IGF3ayAnL15hZ2VudDovICYmICFzZWVuIHsgc2VlbiA9IDE7IGxpbmUgPSAkMDsgc3ViKC9eYWdlbnQ6WyBcdF0qLywgIiIsIGxpbmUpOyBwcmludCBsaW5lIH0nKSIKICBjYXNlICIsJGFnZW50LCIgaW4KICAgICosMSwqfCosb24sKnwqLHllcywqfCosdHJ1ZSwqfCosZW5hYmxlZD0xLCp8KixlbmFibGVkPW9uLCp8KixlbmFibGVkPXllcywqfCosZW5hYmxlZD10cnVlLCopIDs7CiAgICAqKSBndWVzdF9zc2hfcmVmdXNlICJWTSAkVk1JRCBoYXMgbm8gUUVNVSBHdWVzdCBBZ2VudCBjaGFubmVsLCBzbyBpdHMgU1NIIGhvc3Qga2V5IGNhbid0IGJlIGF0dGVzdGVkIjsgcmV0dXJuIDEgOzsKICBlc2FjCiAgZm9yIGF0dGVtcHQgaW4gJChzZXEgMSAiJGF0dGVtcHRzIik7IGRvCiAgICBpZiB0aW1lb3V0IDUgcW0gZ3Vlc3QgY21kICIkVk1JRCIgcGluZyA8L2Rldi9udWxsID4vZGV2L251bGwgMj4mMTsgdGhlbiB1cD0xOyBicmVhazsgZmkKICAgIGlmIFsgIiRhdHRlbXB0IiAtbHQgIiRhdHRlbXB0cyIgXTsgdGhlbiBzbGVlcCA1OyBmaQogIGRvbmUKICBbICIkdXAiID0gMSBdIHx8IHsgZ3Vlc3Rfc3NoX3JlZnVzZSAiUUVNVSBHdWVzdCBBZ2VudCBpbiBWTSAkVk1JRCBkaWQgbm90IGFuc3dlciwgc28gaXRzIFNTSCBob3N0IGtleSBjYW4ndCBiZSBhdHRlc3RlZCI7IHJldHVybiAxOyB9CiAga2V5X2pzb249IiQocW0gZ3Vlc3QgZXhlYyAiJFZNSUQiIC0tIC9iaW4vY2F0IC9ldGMvc3NoL3NzaF9ob3N0X2VkMjU1MTlfa2V5LnB1YiA8L2Rldi9udWxsIDI+L2Rldi9udWxsKSIgXAogICAgfHwgeyBndWVzdF9zc2hfcmVmdXNlICJWTSAkVk1JRCBTU0ggaG9zdCBrZXkgY291bGQgbm90IGJlIHJlYWQgdGhyb3VnaCBRRU1VIEd1ZXN0IEFnZW50IjsgcmV0dXJuIDE7IH0KICBrZXlfbGluZT0iJChwcmludGYgJyVzJyAiJGtleV9qc29uIiB8IC91c3IvYmluL3B5dGhvbjMgLWMgJwppbXBvcnQgYmFzZTY0LGJpbmFzY2lpLGpzb24sc3lzCnRyeToKICAgIGRvY3VtZW50PWpzb24ubG9hZChzeXMuc3RkaW4pCiAgICBmaWVsZHM9ZG9jdW1lbnQuZ2V0KCJvdXQtZGF0YSIsICIiKS5zdHJpcCgpLnNwbGl0KCkKICAgIHJhdz1iYXNlNjQuYjY0ZGVjb2RlKGZpZWxkc1sxXSwgdmFsaWRhdGU9VHJ1ZSkKICAgIGV4cGVjdGVkPWIiXHgwMFx4MDBceDAwXHgwYnNzaC1lZDI1NTE5XHgwMFx4MDBceDAwXHgyMCIKICAgIGlmIGRvY3VtZW50LmdldCgiZXhpdGVkIikgIT0gMSBvciBkb2N1bWVudC5nZXQoImV4aXRjb2RlIikgIT0gMCBvciBsZW4oZmllbGRzKSA8IDIgb3IgZmllbGRzWzBdICE9ICJzc2gtZWQyNTUxOSIgb3IgbGVuKHJhdykgIT0gNTEgb3Igbm90IHJhdy5zdGFydHN3aXRoKGV4cGVjdGVkKToKICAgICAgICByYWlzZSBWYWx1ZUVycm9yKCJpbnZhbGlkIFZNSUQtYm91bmQgU1NIIGhvc3Qga2V5IikKZXhjZXB0IChBdHRyaWJ1dGVFcnJvcixJbmRleEVycm9yLEtleUVycm9yLFR5cGVFcnJvcixWYWx1ZUVycm9yLGJpbmFzY2lpLkVycm9yLGpzb24uSlNPTkRlY29kZUVycm9yKToKICAgIHJhaXNlIFN5c3RlbUV4aXQoMSkKcHJpbnQoInNzaC1lZDI1NTE5ICIrZmllbGRzWzFdKQonKSIgfHwgeyBndWVzdF9zc2hfcmVmdXNlICJWTSAkVk1JRCBkaWQgbm90IGF0dGVzdCBhIHZhbGlkIEVkMjU1MTkgU1NIIGhvc3Qga2V5IjsgcmV0dXJuIDE7IH0KICBHVUVTVF9TU0hfSURFTlRJVFlfRElSPSIkKG1rdGVtcCAtZCAvcnVuL2hpdnJhLWd1ZXN0LXNzaC1pZGVudGl0eS5YWFhYWFhYWCkiIFwKICAgIHx8IHsgZ3Vlc3Rfc3NoX3JlZnVzZSAibm8gcHJpdmF0ZSBkaXJlY3RvcnkgZm9yIHRoZSBhdHRlc3RlZCBTU0ggaG9zdCBrZXkiOyByZXR1cm4gMTsgfQogIGNobW9kIDA3MDAgIiRHVUVTVF9TU0hfSURFTlRJVFlfRElSIgogIEdVRVNUX1NTSF9LTk9XTl9IT1NUUz0iJEdVRVNUX1NTSF9JREVOVElUWV9ESVIva25vd25faG9zdHMiCiAgR1VFU1RfU1NIX0hPU1RfQUxJQVM9ImhpdnJhLXZtaWQtJFZNSUQiCiAgcHJpbnRmICclcyAlc1xuJyAiJEdVRVNUX1NTSF9IT1NUX0FMSUFTIiAiJGtleV9saW5lIiA+ICIkR1VFU1RfU1NIX0tOT1dOX0hPU1RTIgogIGNobW9kIDA2MDAgIiRHVUVTVF9TU0hfS05PV05fSE9TVFMiCiAgR1VFU1RfU1NIX1BJTl9PUFRTPSgtaSAiJFZNX1NTSF9LRVkiIC1vIEJhdGNoTW9kZT15ZXMgLW8gSWRlbnRpdGllc09ubHk9eWVzCiAgICAtbyBTdHJpY3RIb3N0S2V5Q2hlY2tpbmc9eWVzIC1vIEhvc3RLZXlBbGdvcml0aG1zPXNzaC1lZDI1NTE5IC1vIFVwZGF0ZUhvc3RLZXlzPW5vCiAgICAtbyBHbG9iYWxLbm93bkhvc3RzRmlsZT0vZGV2L251bGwgLW8gVXNlcktub3duSG9zdHNGaWxlPSIkR1VFU1RfU1NIX0tOT1dOX0hPU1RTIgogICAgLW8gSG9zdEtleUFsaWFzPSIkR1VFU1RfU1NIX0hPU1RfQUxJQVMiKQogIHJldHVybiAwCn0KIyA8PDwgVk1JRC1ib3VuZCBndWVzdCBTU0ggPDw8CgpWTUlEPSIkezE6LX0iCklOU1RBTkNFX0lEPSIkezI6LX0iClRJRVI9IiR7MzotfSIKCkdVRVNUX0lQPSIiCk1PREU9Ii0tZHJ5LXJ1biIKc2hpZnQgMyAyPi9kZXYvbnVsbCB8fCB0cnVlCmZvciBhIGluICIkQCI7IGRvCiAgY2FzZSAiJGEiIGluCiAgICAtLWFwcGx5KSBNT0RFPSItLWFwcGx5IiA7OwogICAgLS1kcnktcnVuKSBNT0RFPSItLWRyeS1ydW4iIDs7CiAgICAiIikgOzsKICAgICopIEdVRVNUX0lQPSIkYSIgOzsKICBlc2FjCmRvbmUKCmlmIFsgLXogIiRWTUlEIiBdIHx8IFsgLXogIiRJTlNUQU5DRV9JRCIgXSB8fCBbIC16ICIkVElFUiIgXTsgdGhlbgogIGVjaG8gInVzYWdlOiAkMCA8dm1pZD4gPGluc3RhbmNlLWlkPiA8dGllcj4gW2d1ZXN0LWlwXSBbLS1hcHBseV0iID4mMgogIGV4aXQgMQpmaQoKIyBLZWVwIGEgdW5pdmVyc2FsIHJlc3RvcmUgc2FmZXR5IG5ldCwgaW5jbHVkaW5nIHRoZSBiYXNlIGNyZWRpdCB0aWVyLiBVbmtub3duCiMgdGllcnMgYXJlIHN0aWxsIHJlZnVzZWQgc28gYSBjYWxsZXIgdHlwbyBjYW5ub3Qgc2lsZW50bHkgc2VsZWN0IGEgcG9saWN5LgpjYXNlICIkVElFUiIgaW4KICBvcGVyYXRvcnxmbGVldHxjb21tYW5kfHdzX2Nsb3VkX3Byb3x3c19jbG91ZF9wb3dlcnxjcmVkaXRfYmFzZXxjcmVkaXRfcHJvfGNyZWRpdF9wb3dlcnxwYWlkfHByb3xwb3dlcikgOiA7OwogICopIGVjaG8gInJlZnVzaW5nIHJlc3RpYyBiYWNrdXAgZm9yIHVuc3VwcG9ydGVkIHRpZXI6ICRUSUVSIiA+JjI7IGV4aXQgMiA7Owplc2FjCgojIERlZmVuc2UtaW4tZGVwdGg6IHZhbGlkYXRlIHZtaWQgYW5kIHN0cmljdCBVVUlEIGluc3RhbmNlIGlkIHNoYXBlIChwcmV2ZW50cyBvcHRpb24gaW5qZWN0aW9uKS4KaWYgISBbWyAiJFZNSUQiID1+IF5bMC05XSskIF1dOyB0aGVuCiAgZWNobyAidW5zYWZlIHZtaWQ6ICRWTUlEIiA+JjI7IGV4aXQgMQpmaQppZiAhIFtbICIkSU5TVEFOQ0VfSUQiID1+IF5bMC05YS1mXXs4fS1bMC05YS1mXXs0fS1bMC05YS1mXXs0fS1bMC05YS1mXXs0fS1bMC05YS1mXXsxMn0kIF1dOyB0aGVuCiAgZWNobyAidW5zYWZlIGluc3RhbmNlIGlkOiAkSU5TVEFOQ0VfSUQiID4mMjsgZXhpdCAxCmZpCgpWTV9TU0hfS0VZPSIke0hFUk1FU19WTV9PUkNIRVNUUkFUT1JfS0VZOi0vZXRjL2hpdnJhL2tleXMvdm0tb3JjaGVzdHJhdG9yfSIKTUlSUk9SX1JPT1Q9IiR7SEVSTUVTX1JFU1RJQ19NSVJST1JfUk9PVDotL3Zhci9saWIvaGVybWVzLXJlc3RpYy1zcmN9IgpTUkM9IiRNSVJST1JfUk9PVC8kSU5TVEFOQ0VfSUQiClJFUE89IiR7SEVSTUVTX1JFU1RJQ19SRVBPX09WRVJSSURFOi1zZnRwOmNvbGQ6cmVzdGljLyRJTlNUQU5DRV9JRH0iCmV4cG9ydCBSRVNUSUNfQ0FDSEVfRElSPSIke1JFU1RJQ19DQUNIRV9ESVI6LS92YXIvbGliL2hlcm1lcy1yZXN0aWMtY2FjaGV9IgpLRUVQX0RBSUxZPSIke0hFUk1FU19SRVNUSUNfS0VFUF9EQUlMWTotN30iCktFRVBfV0VFS0xZPSIke0hFUk1FU19SRVNUSUNfS0VFUF9XRUVLTFk6LTR9IgpLRUVQX01PTlRITFk9IiR7SEVSTUVTX1JFU1RJQ19LRUVQX01PTlRITFk6LTN9IgoKIyBDYWNoZSAvIHJlZ2VuZXJhYmxlIGRpcnMgZXhjbHVkZWQgZnJvbSB3ZWJ1aS1zdGF0ZSAocmVsYXRpdmUgdG8gdGhlIHZvbHVtZSByb290KS4KIyBLZWVwIGNoYXRzL3Nlc3Npb25zL2pvdXJuYWxzL3Byb2ZpbGVzL2NvbmZpZy9hZ2VudC1tZW1vcnk7IGRyb3AgbW9kZWwgKyBwa2cgY2FjaGVzLgpXRUJVSV9TVEFURV9FWENMVURFUz0oCiAgImhvbWUvLmNhY2hlIiAiaG9tZS8ubnBtIiAiaG9tZS8ubG9jYWwvc2hhcmUvdXYiICJob21lLy5sb2NhbC9zaGFyZS9wbnBtIgogICIqKi9ub2RlX21vZHVsZXMiICIqKi9fX3B5Y2FjaGVfXyIgIioqLy52ZW52IiAiKiovKi50bXAiCikKV09SS1NQQUNFX0VYQ0xVREVTPSgKICAiKiovbm9kZV9tb2R1bGVzIiAiKiovLnZlbnYiICIqKi9fX3B5Y2FjaGVfXyIgIioqLy5naXQvb2JqZWN0cyIKICAiKiovdGFyZ2V0L2RlYnVnIiAiKiovdGFyZ2V0L3JlbGVhc2UiCikKCiMgRGVyaXZlIHRoZSBndWVzdCBJUCBmcm9tIHRoZSBob3N0J3MgYXV0aG9yaXRhdGl2ZSBxbSBjb25maWcgaWYgbm90IHN1cHBsaWVkLgppZiBbIC16ICIkR1VFU1RfSVAiIF07IHRoZW4KICBHVUVTVF9JUD0iJChxbSBjb25maWcgIiRWTUlEIiAyPi9kZXYvbnVsbCB8IHNlZCAtbiAncyNeaXBjb25maWcwOi4qW14wLTldaXA9XChbMC05XVswLTkuXVx7NixcfVwpLiojXDEjcCcgfCBoZWFkIC0xKSIKZmkKaWYgWyAteiAiJEdVRVNUX0lQIiBdOyB0aGVuCiAgZWNobyAiUkVGVVNJTkdfQkFDS1VQX05PX0dVRVNUX0lQIHZtaWQ9JFZNSUQgaW5zdGFuY2U9JElOU1RBTkNFX0lEIiA+JjI7IGV4aXQgMwpmaQoKV0VCVUlfU1RBVEVfVk9MPSIvdmFyL2xpYi9kb2NrZXIvdm9sdW1lcy9hZ2VudC0ke0lOU1RBTkNFX0lEfV93ZWJ1aS1zdGF0ZS9fZGF0YSIKV09SS1NQQUNFX1ZPTD0iL3Zhci9saWIvZG9ja2VyL3ZvbHVtZXMvYWdlbnQtJHtJTlNUQU5DRV9JRH1fd2VidWktd29ya3NwYWNlL19kYXRhIgoKZWNobyAiUkVTVElDX0JBQ0tVUF9CRUdJTiB2bWlkPSRWTUlEIGluc3RhbmNlPSRJTlNUQU5DRV9JRCB0aWVyPSRUSUVSIGd1ZXN0X2lwPSRHVUVTVF9JUCByZXBvPSRSRVBPIG1vZGU9JE1PREUgaG9zdD0kKGhvc3RuYW1lKSIKCmlmIFsgIiRNT0RFIiAhPSAiLS1hcHBseSIgXTsgdGhlbgogIGVjaG8gIkRSWV9SVU4gd291bGQgcnN5bmMgJFdFQlVJX1NUQVRFX1ZPTCArICRXT1JLU1BBQ0VfVk9MIGZyb20gJEdVRVNUX0lQIGludG8gJFNSQywgdGhlbiByZXN0aWMgYmFja3VwIC0+ICRSRVBPIgogIGVjaG8gIkRSWV9SVU4gcmV0ZW50aW9uOiAtLWtlZXAtZGFpbHkgJEtFRVBfREFJTFkgLS1rZWVwLXdlZWtseSAkS0VFUF9XRUVLTFkgLS1rZWVwLW1vbnRobHkgJEtFRVBfTU9OVEhMWSIKICBleGl0IDAKZmkKCiMgQSBtaXJyb3IgaXMgdGVtcG9yYXJ5IHN0YWdpbmcgb24gdGhlIFBWRSByb290IGRpc2suIFJlZnVzZSB0byBiZWdpbiBhIG5ldwojIHN0YWdpbmcgY29weSB3aGVuIHRoZSBob3N0IGlzIGFscmVhZHkgc2hvcnQgb24gc3BhY2U7IGEgc3VjY2Vzc2Z1bCBzbmFwc2hvdAojIHJlbW92ZXMgaXRzIG1pcnJvciBiZWxvdy4KbWtkaXIgLXAgIiRNSVJST1JfUk9PVCIKTUlOX0hPU1RfRElTS19NQj0iJHtIRVJNRVNfUkVTVElDX01JTl9ESVNLX0ZMT09SX01COi04MDAwfSIKQVZBSUxfTUI9IiQoZGYgLUJNIC0tb3V0cHV0PWF2YWlsICIkTUlSUk9SX1JPT1QiIDI+L2Rldi9udWxsIHwgdGFpbCAtMSB8IHRyIC1kYyAnMC05JykiCmlmIFsgLW4gIiRBVkFJTF9NQiIgXSAmJiBbICIkQVZBSUxfTUIiIC1sdCAiJE1JTl9IT1NUX0RJU0tfTUIiIF07IHRoZW4KICBlY2hvICJSRUZVU0lOR19CQUNLVVBfTE9XX0hPU1RfRElTSyBhdmFpbF9tYj0kQVZBSUxfTUIgZmxvb3JfbWI9JE1JTl9IT1NUX0RJU0tfTUIgcm9vdD0kTUlSUk9SX1JPT1Qgdm1pZD0kVk1JRCBpbnN0YW5jZT0kSU5TVEFOQ0VfSUQgaG9zdD0kKGhvc3RuYW1lKSIgPiYyCiAgZXhpdCA5CmZpCgppZiBbIC16ICIke1JFU1RJQ19QQVNTV09SRDotfSIgXTsgdGhlbgogIGVjaG8gIlJFRlVTSU5HX0JBQ0tVUF9OT19SRVNUSUNfUEFTU1dPUkQgdm1pZD0kVk1JRCBpbnN0YW5jZT0kSU5TVEFOQ0VfSUQiID4mMjsgZXhpdCA0CmZpCmlmICEgY29tbWFuZCAtdiByZXN0aWMgPi9kZXYvbnVsbCAyPiYxOyB0aGVuCiAgZWNobyAicmVzdGljIG5vdCBpbnN0YWxsZWQ7IGF0dGVtcHRpbmcgYXB0LWdldCBpbnN0YWxsIiA+JjIKICBERUJJQU5fRlJPTlRFTkQ9bm9uaW50ZXJhY3RpdmUgYXB0LWdldCBpbnN0YWxsIC15IHJlc3RpYyA+L2Rldi9udWxsIDI+JjEgfHwgeyBlY2hvICJSRVNUSUNfSU5TVEFMTF9GQUlMRUQiID4mMjsgZXhpdCA1OyB9CmZpCgojIFNlcmlhbGl6ZSBwZXItaW5zdGFuY2UgcnVucyBvbiB0aGlzIGhvc3QuCkxPQ0s9Ii92YXIvbG9jay9oZXJtZXMtcmVzdGljLSRJTlNUQU5DRV9JRC5sb2NrIgpleGVjIDk+IiRMT0NLIgppZiAhIGZsb2NrIC1uIDk7IHRoZW4KICBlY2hvICJBTFJFQURZX1JVTk5JTkcgaW5zdGFuY2U9JElOU1RBTkNFX0lEIiA+JjI7IGV4aXQgMApmaQoKbWtkaXIgLXAgIiRTUkMvd2VidWktc3RhdGUiICIkU1JDL3dlYnVpLXdvcmtzcGFjZSIgIiRSRVNUSUNfQ0FDSEVfRElSIgoKIyBBdHRlc3QgdGhlIGd1ZXN0J3MgU1NIIGhvc3Qga2V5IChRRU1VIEd1ZXN0IEFnZW50KSBiZWZvcmUgdGhlIGZpcnN0IHJzeW5jIG9yIHNzaCBjb25uZWN0aW9uLgp0cmFwIGNsZWFudXBfaGl2cmFfZ3Vlc3Rfc3NoX2lkZW50aXR5IEVYSVQgSFVQIElOVCBURVJNCmF0dGVzdF9ndWVzdF9zc2hfcGluIDEyIHx8IGV4aXQgMTAKU1NIX09QVFM9KCIke0dVRVNUX1NTSF9QSU5fT1BUU1tAXX0iIC1vIENvbm5lY3RUaW1lb3V0PTE1IC1vIFNlcnZlckFsaXZlSW50ZXJ2YWw9MTUgLW8gU2VydmVyQWxpdmVDb3VudE1heD00KQpwcmludGYgLXYgU1NIX1JTSF9DTUQgJyVxICcgc3NoICIke1NTSF9PUFRTW0BdfSIKU1NIX1JTSF9DTUQ9IiR7U1NIX1JTSF9DTUQlIH0iCgojIC0tLSByc3luYyB0aGUgZ3Vlc3Qgdm9sdW1lcyBpbnRvIHRoZSBob3N0IG1pcnJvci4gYHN1ZG8gcnN5bmNgIG9uIHRoZSBndWVzdCByZWFkcwojICAgICByb290LW93bmVkIERvY2tlciB2b2x1bWUgZGF0YTsgcmV0cnkgdG8gcmlkZSBvdXQgdHJhbnNpZW50IGd1ZXN0IHJlYm9vdHMgLyBuZXQgYmxpcHMuIC0tLQpyc3luY19wdWxsKCkgewogIGxvY2FsIHJlbW90ZT0iJDEiIGRlc3Q9IiQyIjsgc2hpZnQgMgogIGxvY2FsIGV4Y2x1ZGVzPSgiJEAiKQogIGxvY2FsIGFyZ3M9KC1ybHB0IC0tbm8tZGV2aWNlcyAtLW5vLXNwZWNpYWxzIC0tbm8tc3VwZXIgLS1zYWZlLWxpbmtzIC0tY2htb2Q9RnVnby1zIC0tZGVsZXRlIC0tcGFydGlhbCAtLXRpbWVvdXQ9MTgwIC0tcnN5bmMtcGF0aD0ic3VkbyByc3luYyIgLWUgIiRTU0hfUlNIX0NNRCIpCiAgbG9jYWwgZTsgZm9yIGUgaW4gIiR7ZXhjbHVkZXNbQF19IjsgZG8gYXJncys9KC0tZXhjbHVkZSAiJGUiKTsgZG9uZQogIGxvY2FsIGF0dGVtcHQKICBmb3IgYXR0ZW1wdCBpbiAxIDIgMzsgZG8KICAgIGlmIGlvbmljZSAtYzIgLW43IG5pY2UgLW4xMCByc3luYyAiJHthcmdzW0BdfSIgImhlcm1lc0AkR1VFU1RfSVA6JHJlbW90ZS8iICIkZGVzdC8iOyB0aGVuCiAgICAgIGVjaG8gIlJTWU5DX09LIHNyYz0kcmVtb3RlIGF0dGVtcHQ9JGF0dGVtcHQiCiAgICAgIHJldHVybiAwCiAgICBmaQogICAgZWNobyAiUlNZTkNfUkVUUlkgc3JjPSRyZW1vdGUgYXR0ZW1wdD0kYXR0ZW1wdCIgPiYyCiAgICBzbGVlcCAkKChhdHRlbXB0ICogMTApKQogIGRvbmUKICBlY2hvICJSU1lOQ19GQUlMRUQgc3JjPSRyZW1vdGUiID4mMgogIHJldHVybiAxCn0KCiMgd2VidWktc3RhdGUgaXMgcmVxdWlyZWQ7IHdvcmtzcGFjZSBpcyBiZXN0LWVmZm9ydCAobGFyZ2UsIGFuZCBtYXkgYmUgaHVnZS9hYnNlbnQpLgpyc3luY19wdWxsICIkV0VCVUlfU1RBVEVfVk9MIiAiJFNSQy93ZWJ1aS1zdGF0ZSIgIiR7V0VCVUlfU1RBVEVfRVhDTFVERVNbQF19IiBcCiAgfHwgeyBlY2hvICJSRVNUSUNfQkFDS1VQX0FCT1JUIHJlYXNvbj13ZWJ1aV9zdGF0ZV9yc3luY19mYWlsZWQiID4mMjsgZXhpdCA2OyB9CldPUktTUEFDRV9PSz0xCmlmIHNzaCAiJHtTU0hfT1BUU1tAXX0iICJoZXJtZXNAJEdVRVNUX0lQIiAic3VkbyB0ZXN0IC1kICckV09SS1NQQUNFX1ZPTCciIDI+L2Rldi9udWxsOyB0aGVuCiAgcnN5bmNfcHVsbCAiJFdPUktTUEFDRV9WT0wiICIkU1JDL3dlYnVpLXdvcmtzcGFjZSIgIiR7V09SS1NQQUNFX0VYQ0xVREVTW0BdfSIgfHwgV09SS1NQQUNFX09LPTAKZWxzZQogIGVjaG8gIldPUktTUEFDRV9BQlNFTlQgdm9sPSRXT1JLU1BBQ0VfVk9MIgpmaQoKIyAtLS0gcmVzdGljOiBpbml0LWlmLW5lZWRlZCwgY2xlYXIgc3RhbGUgbG9ja3MsIHNuYXBzaG90LCBwcnVuZSAtLS0KaWYgISByZXN0aWMgLXIgIiRSRVBPIiBjYXQgY29uZmlnID4vZGV2L251bGwgMj4mMTsgdGhlbgogIGVjaG8gIlJFU1RJQ19JTklUIHJlcG89JFJFUE8iCiAgcmVzdGljIC1yICIkUkVQTyIgaW5pdCA+L2Rldi9udWxsIDI+JjEgfHwgeyBlY2hvICJSRVNUSUNfSU5JVF9GQUlMRUQgcmVwbz0kUkVQTyIgPiYyOyBleGl0IDc7IH0KZmkKcmVzdGljIC1yICIkUkVQTyIgdW5sb2NrID4vZGV2L251bGwgMj4mMSB8fCB0cnVlCgpCQUNLVVBfVFM9IiQoZGF0ZSAtdSArJVktJW0tJWRUJUg6JU06JVNaKSIKc2V0ICtlCkJBQ0tVUF9PVVQ9IiQoaW9uaWNlIC1jMiAtbjcgbmljZSAtbjEwIHJlc3RpYyAtciAiJFJFUE8iIGJhY2t1cCBcCiAgLS10YWcgaGVybWVzLWRhaWx5IC0tdGFnICJpbnN0YW5jZTokSU5TVEFOQ0VfSUQiIFwKICAtLWhvc3QgIiRJTlNUQU5DRV9JRCIgXAogICIkU1JDL3dlYnVpLXN0YXRlIiAiJFNSQy93ZWJ1aS13b3Jrc3BhY2UiIDI+JjEpIgpCQUNLVVBfUkM9JD8Kc2V0IC1lCmVjaG8gIiRCQUNLVVBfT1VUIiB8IHRhaWwgLTEyCmlmIFsgIiRCQUNLVVBfUkMiIC1uZSAwIF07IHRoZW4KICBlY2hvICJSRVNUSUNfQkFDS1VQX0ZBSUxFRCByYz0kQkFDS1VQX1JDIGluc3RhbmNlPSRJTlNUQU5DRV9JRCIgPiYyCiAgZXhpdCA4CmZpCgpTTkFQX0lEPSIkKHJlc3RpYyAtciAiJFJFUE8iIHNuYXBzaG90cyAtLWpzb24gLS1sYXRlc3QgMSAyPi9kZXYvbnVsbCB8IHNlZCAtbiAncy8uKiJzaG9ydF9pZCI6IlwoWzAtOWEtZl0qXCkiLiovXDEvcCcgfCB0YWlsIC0xKSIKaWYgWyAteiAiJFNOQVBfSUQiIF07IHRoZW4KICBlY2hvICJSRVNUSUNfU05BUFNIT1RfVkVSSUZZX0ZBSUxFRCBpbnN0YW5jZT0kSU5TVEFOQ0VfSUQ7IHByZXNlcnZpbmcgbWlycm9yPSRTUkMiID4mMgogIGV4aXQgOApmaQoKIyBSZXRlbnRpb246IHBydW5lIG9sZCByZXN0b3JlIHBvaW50cyAoY2hlYXAgdGhhbmtzIHRvIGRlZHVwKS4KcmVzdGljIC1yICIkUkVQTyIgZm9yZ2V0IFwKICAtLWtlZXAtZGFpbHkgIiRLRUVQX0RBSUxZIiAtLWtlZXAtd2Vla2x5ICIkS0VFUF9XRUVLTFkiIC0ta2VlcC1tb250aGx5ICIkS0VFUF9NT05USExZIiBcCiAgLS1wcnVuZSA+L2Rldi9udWxsIDI+JjEgfHwgZWNobyAiUkVTVElDX0ZPUkdFVF9XQVJOIGluc3RhbmNlPSRJTlNUQU5DRV9JRCIgPiYyCgplY2hvICJSRVNUSUNfQkFDS1VQX09LIGluc3RhbmNlPSRJTlNUQU5DRV9JRCBzbmFwc2hvdD0ke1NOQVBfSUQ6LXVua25vd259IHRzPSRCQUNLVVBfVFMgd29ya3NwYWNlX29rPSRXT1JLU1BBQ0VfT0sgcmVwbz0kUkVQTyBob3N0PSQoaG9zdG5hbWUpIgoKIyBUaGUgb2ZmLWhvc3Qgc25hcHNob3QgaXMgbm93IGF1dGhvcml0YXRpdmUuIEtlZXBpbmcgYSBmdWxsIGNvcHkgZm9yIGV2ZXJ5CiMgdGVuYW50IG9uIHRoZSBQVkUgcm9vdCBkaXNrIGdyb3dzIHdpdGhvdXQgYm91bmQgYW5kIGV2ZW50dWFsbHkgYmxvY2tzIGV2ZXJ5CiMgYmFja3VwIG9uIHRoYXQgaG9zdC4gUmVtb3ZlIG9ubHkgdGhlIGV4YWN0LCBVVUlELXZhbGlkYXRlZCBzdGFnaW5nIHBhdGggYWZ0ZXIKIyBzbmFwc2hvdCB2ZXJpZmljYXRpb247IGEgZmFpbGVkIGJhY2t1cCBkZWxpYmVyYXRlbHkgcHJlc2VydmVzIGl0IGZvciBkaWFnbm9zaXMuCmNhc2UgIiRTUkMiIGluCiAgIiRNSVJST1JfUk9PVCIvIiRJTlNUQU5DRV9JRCIpCiAgICBNSVJST1JfS0I9IiQoZHUgLXNrICIkU1JDIiAyPi9kZXYvbnVsbCB8IGN1dCAtZjEpIjsgTUlSUk9SX0tCPSIke01JUlJPUl9LQjotMH0iCiAgICBpZiBybSAtcmYgLS0gIiRTUkMiOyB0aGVuCiAgICAgIGVjaG8gIlJFU1RJQ19NSVJST1JfQ0xFQU5VUF9PSyBpbnN0YW5jZT0kSU5TVEFOQ0VfSUQgZnJlZWRfbWI9JCgoTUlSUk9SX0tCIC8gMTAyNCkpIgogICAgZWxzZQogICAgICBlY2hvICJSRVNUSUNfTUlSUk9SX0NMRUFOVVBfRkFJTEVEIGluc3RhbmNlPSRJTlNUQU5DRV9JRCBtaXJyb3I9JFNSQyIgPiYyCiAgICBmaQogICAgOzsKICAqKQogICAgZWNobyAiUkVTVElDX01JUlJPUl9DTEVBTlVQX1JFRlVTRUQgdW5zYWZlX21pcnJvcl9wYXRoPSRTUkMgaW5zdGFuY2U9JElOU1RBTkNFX0lEIiA+JjIKICAgIDs7CmVzYWMK";

// PostgREST caps an unpaged read, so the keep-set is read page by page, in id order,
// until the table is exhausted. A row past the cap would otherwise look stale and
// lose its mirror. Returns null when a page fails, so the caller skips the trim.
const KEEP_PAGE_SIZE = 1000;
const SAFE_PROXMOX_HOST_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
async function listKeepIdRows(host: string): Promise<string[] | null> {
  if (!SAFE_PROXMOX_HOST_RE.test(host)) return null;
  const ids: string[] = [];
  let cursor: string | null = null;
  for (;;) {
    let query = supabaseAdmin!
      .from("hermes_instances")
      .select("id")
      .is("deleted_at", null)
      .or(`proxmox_node.eq.${host},proxmox_node.is.null`);
    if (cursor) query = query.gt("id", cursor);
    const { data, error } = await query
      .order("id", { ascending: true })
      .limit(KEEP_PAGE_SIZE);
    if (error || !Array.isArray(data)) return null;
    const page = data as Array<{ id: string }>;
    ids.push(...page.map((r) => r.id));
    if (page.length < KEEP_PAGE_SIZE) return ids;
    cursor = page[page.length - 1].id;
  }
}

type BackupCandidate = {
  id: string;
  proxmox_node: string | null;
  proxmox_vmid: number | null;
  resource_tier: string | null;
  lifecycle_state: string | null;
  status: string | null;
  ipv4_address?: string | null;
  last_instance_backup_at?: string | null;
};

function envBool(name: string, fallback: boolean): boolean {
  const v = process.env[name]?.trim().toLowerCase();
  if (!v) return fallback;
  return v === "true" || v === "1" || v === "yes";
}

function envInt(name: string, fallback: number): number {
  const v = process.env[name]?.trim();
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

function envList(name: string, fallback: string[]): string[] {
  const v = process.env[name]?.trim();
  if (!v) return fallback;
  return v.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

// Host output goes through the shared redactor, so the same token shapes are masked here as in
// ops_events and the push gate. A PEM-only copy here let provider keys, bot tokens and AWS keys through.
function redactHostOutput(value: string, max = 8000): string {
  return redactSensitiveCommandOutput(value, max);
}

// Per-instance restic repository password, derived deterministically so it never
// has to be stored per-instance. A Storage Box compromise without this master key
// cannot decrypt any repo; each instance's repo has a distinct key.
function deriveResticPassword(instanceId: string): string {
  const master = process.env.HERMES_RESTIC_MASTER_KEY?.trim();
  if (!master) throw new Error("HERMES_RESTIC_MASTER_KEY not configured");
  return createHmac("sha256", master).update(instanceId).digest("hex");
}

function buildInstallResticScript(): string {
  return `install -d -m 755 /usr/local/sbin
${buildColdStorageInstallScriptOrExit()}
base64 -d > /usr/local/sbin/backup-vm-restic.sh <<'HERMES_RESTIC_BACKUP_SCRIPT'
${RESTIC_BACKUP_SCRIPT_B64}
HERMES_RESTIC_BACKUP_SCRIPT
chmod 755 /usr/local/sbin/backup-vm-restic.sh
command -v restic >/dev/null 2>&1 || (DEBIAN_FRONTEND=noninteractive apt-get install -y restic >/dev/null 2>&1 || true)`;
}

function buildRunScript(row: BackupCandidate, password: string, apply: boolean): string {
  const args = [
    String(row.proxmox_vmid),
    shellQuote(row.id),
    shellQuote(row.resource_tier!),
    apply ? "--apply" : "--dry-run",
  ].join(" ");
  return `set -euo pipefail
${buildInstallResticScript()}
export RESTIC_PASSWORD=${shellQuote(password)}
${HOST_BACKUP_DEADLINE} /usr/local/sbin/backup-vm-restic.sh ${args}
`;
}

// Restore drill: restore the latest snapshot into a scratch folder on the host,
// check it, compare it with the live box and delete it. It reads the repo with
// the same per-instance password the backup wrote it with.
function buildRestoreDrillHostScript(instanceId: string, vmid: number, password: string): string {
  return `set -euo pipefail
${buildColdStorageInstallScriptOrExit()}
export RESTIC_PASSWORD=${shellQuote(password)}
${buildRestoreDrillScript({ instanceId, vmid })}`;
}

function validateCandidate(row: BackupCandidate): string | null {
  if (!SAFE_INSTANCE_ID.test(row.id)) return "unsafe_instance_id";
  if (!row.proxmox_node) return "missing_proxmox_node";
  if (!row.proxmox_vmid || row.proxmox_vmid <= 0) return "missing_proxmox_vmid";
  if (!row.resource_tier || !SAFE_TIER.test(row.resource_tier)) return "unsafe_resource_tier";
  return null;
}

async function handle(req: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return apiError("Cron secret is not configured", 500);
  if (!verifyBearerHeader(req, cronSecret)) return apiError("Unauthorized", 401);
  if (!supabaseAdmin) return apiError("Database not configured", 500);
  if (!process.env.HERMES_RESTIC_MASTER_KEY?.trim()) {
    return apiError("HERMES_RESTIC_MASTER_KEY not configured", 500);
  }

  const enabled = envBool("DAILY_INSTANCE_BACKUPS_ENABLED", false);
  const batchSize = Math.max(1, Math.min(50, envInt("DAILY_INSTANCE_BACKUPS_BATCH_SIZE", 10)));
  const tiers = envList("DAILY_INSTANCE_BACKUPS_TIERS", DEFAULT_TIERS);
  // Rows are "due" if never backed up (NULL cursor) or backed up before this
  // cutoff. ~20h (not 24h) gives slack so a daily run never skips a row just
  // because yesterday's run finished a few hours late.
  const dueAfterHours = Math.max(1, envInt("DAILY_INSTANCE_BACKUPS_DUE_AFTER_HOURS", 20));
  const cutoffIso = new Date(Date.now() - dueAfterHours * 60 * 60 * 1000).toISOString();

  // Converge the whole paid fleet: order by the rotation cursor ascending with
  // NULLS FIRST (never-backed-up rows go first), and filter to rows that are due
  // (cursor NULL or older than the cutoff). On success we stamp
  // last_instance_backup_at = now(), so each run advances to the next-oldest
  // cohort instead of re-rolling the oldest N forever. Mirrors the fleet-sync
  // last_synced_at convergence fix on redeploy-webui-instances.
  const { data, error } = await supabaseAdmin
    .from("hermes_instances")
    .select("id, proxmox_node, proxmox_vmid, resource_tier, lifecycle_state, status, ipv4_address, last_instance_backup_at")
    .eq("lifecycle_state", "active")
    .eq("status", "running")
    .is("deleted_at", null)
    .not("proxmox_node", "is", null)
    .not("proxmox_vmid", "is", null)
    .in("resource_tier", tiers)
    .or(`last_instance_backup_at.is.null,last_instance_backup_at.lt.${cutoffIso}`)
    .order("last_instance_backup_at", { ascending: true, nullsFirst: true })
    .order("id", { ascending: true })
    .limit(batchSize);

  if (error) {
    log.error("daily instance backup candidate query failed", error, {
      source: LOG_SOURCE,
      route: ROUTE,
      failureType: "daily_instance_backup_candidates_query_failed",
    });
    return apiError("Daily instance backup candidate query failed", 500);
  }

  const candidates = ((data ?? []) as BackupCandidate[]).filter((row) => {
    const reason = validateCandidate(row);
    if (reason) {
      log.warn("skipping invalid daily instance backup candidate", {
        source: LOG_SOURCE,
        route: ROUTE,
        failureType: reason,
        instanceId: row.id,
      });
      return false;
    }
    return true;
  });

  const manualAction = req.nextUrl.searchParams.get("action")?.trim() ?? "";

  // Advance the rotation cursor for a *processed* row. The cursor
  // (last_instance_backup_at) is the fleet-convergence rotation key, ordered
  // NULLS-FIRST/oldest-first. Previously it was stamped ONLY on success, so a
  // perpetually-slow/failing instance (e.g. first-time restic init of a huge
  // workspace) never advanced, stayed at the front of the queue, and was
  // re-picked first EVERY run — permanently starving the rest of the paid fleet
  // and defeating the convergence design. We now advance the cursor on every
  // processed row (success OR failure) so a stuck row rotates to the back rather
  // than blocking the fleet; the honest "this backup failed" signal lives in the
  // per-instance results + the ops-event below, not in this rotation cursor.
  // Best-effort: a stamp failure must not fail the run, but it would make the
  // next run re-pick this row, so log it for visibility.
  async function stampBackupCursor(instanceId: string): Promise<void> {
    try {
      const { error: stampError } = await supabaseAdmin!
        .from("hermes_instances")
        .update({ last_instance_backup_at: new Date().toISOString() })
        .eq("id", instanceId);
      if (stampError) {
        log.warn("failed to stamp daily instance backup cursor", {
          source: LOG_SOURCE,
          route: ROUTE,
          failureType: "daily_instance_backup_cursor_stamp_failed",
          instanceId,
          message: stampError.message,
        });
      }
    } catch (err) {
      log.warn("failed to stamp daily instance backup cursor", {
        source: LOG_SOURCE,
        route: ROUTE,
        failureType: "daily_instance_backup_cursor_stamp_threw",
        instanceId,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Orphan-mirror space reclaimed this run (for the response + logs). Best-effort
  // throughout: a reconcile failure must NEVER block or fail the actual backups.
  let reconciledRemoved = 0;
  let reconciledFreedMb = 0;

  // Reclaim per-instance rsync mirrors on `host` for instances that are no longer
  // live there (deleted, or migrated to another host). Runs at the top of a host
  // lane, before its backups, so it self-heals host-root disk pressure and gives
  // the disk-headroom guard room again. See buildReconcileMirrorsScript.
  async function reconcileHostMirrors(host: string): Promise<void> {
    if (!SAFE_HOST.test(host)) return;
    try {
      const hostEnv = resolveProxmoxHostEnv(
        { hostId: null, hostSlug: host, envPrefix: null, failClosed: true },
        process.env
      );
      // Keep mirrors for instances still on THIS host, plus node-ambiguous rows
      // (proxmox_node NULL — mid-provision/migration) which must never be trimmed.
      const keepRows = await listKeepIdRows(host);
      if (!keepRows) return;
      // Cross-check the paged list against a fresh exact count. If rows moved while we
      // read, the two disagree; skip the trim rather than remove a mirror that may be live.
      if (!SAFE_PROXMOX_HOST_RE.test(host)) return;
      const { count, error: countError } = await supabaseAdmin!
        .from("hermes_instances")
        .select("id", { count: "exact", head: true })
        .is("deleted_at", null)
        .or(`proxmox_node.eq.${host},proxmox_node.is.null`);
      if (countError || count !== keepRows.length) {
        log.warn("mirror reconcile skipped: keep-set disagrees with a fresh count", {
          source: LOG_SOURCE,
          route: ROUTE,
          failureType: "daily_instance_backup_mirror_reconcile_skipped",
          proxmox_node: host,
          listed: keepRows.length,
          counted: count,
        });
        return;
      }
      const keepIds = keepRows.filter((id) => SAFE_INSTANCE_ID.test(id));
      // Never hand the host an empty keep-set (it would trim every mirror). A host
      // we're backing up always has ≥1 live instance, so 0 means a query hiccup.
      if (keepIds.length === 0) return;
      const result = await runProxmoxHostScript(
        buildReconcileMirrorsScript(keepIds),
        hostEnv,
        { timeoutMs: RECONCILE_TIMEOUT_MS }
      );
      const done = /RECONCILE_DONE\s+host=\S+\s+removed=(\d+)\s+freed_mb=(\d+)/.exec(
        result.stdout ?? ""
      );
      if (done) {
        const removed = Number.parseInt(done[1], 10) || 0;
        const freedMb = Number.parseInt(done[2], 10) || 0;
        reconciledRemoved += removed;
        reconciledFreedMb += freedMb;
        if (removed > 0) {
          log.warn("reclaimed stale restic mirrors", {
            source: LOG_SOURCE,
            route: ROUTE,
            failureType: "daily_instance_backup_mirror_reconcile",
            proxmox_node: host,
            removed,
            freedMb,
          });
        }
      }
    } catch (err) {
      // Env drift / SSH blip during reconcile must not touch the backups.
      log.warn("mirror reconcile failed", {
        source: LOG_SOURCE,
        route: ROUTE,
        failureType: "daily_instance_backup_mirror_reconcile_failed",
        proxmox_node: host,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Prove one instance's backup restores (?action=restore-drill&instanceId=<id>).
  // Nothing is written to the guest or the database; see restic-restore-drill.ts.
  if (manualAction === "restore-drill") {
    if (!envBool("DAILY_INSTANCE_BACKUP_RESTORE_DRILL_ENABLED", false)) {
      return apiError("restore drill is disabled (DAILY_INSTANCE_BACKUP_RESTORE_DRILL_ENABLED)", 403);
    }
    const instanceId = req.nextUrl.searchParams.get("instanceId")?.trim() ?? "";
    if (!SAFE_INSTANCE_ID.test(instanceId)) return apiError("instanceId is required", 400);
    const { data: target, error: targetError } = await supabaseAdmin
      .from("hermes_instances")
      .select("id, proxmox_node, proxmox_vmid")
      .eq("id", instanceId)
      .is("deleted_at", null)
      .maybeSingle();
    if (targetError) return apiError(`instance lookup failed: ${targetError.message}`, 500);
    const placed = target as { id: string; proxmox_node: string | null; proxmox_vmid: number | null } | null;
    if (!placed || !placed.proxmox_node || !SAFE_HOST.test(placed.proxmox_node) || !placed.proxmox_vmid) {
      return apiError("instance not found or not placed on a host", 404);
    }
    const hostEnv = resolveProxmoxHostEnv(
      { hostId: null, hostSlug: placed.proxmox_node, envPrefix: null, failClosed: true },
      process.env
    );
    const result = await runProxmoxHostScript(
      buildRestoreDrillHostScript(placed.id, placed.proxmox_vmid, deriveResticPassword(placed.id)),
      hostEnv,
      { timeoutMs: HOST_BACKUP_TIMEOUT_MS }
    );
    const drill = parseRestoreDrillResult(result.stdout ?? "");
    const payload = {
      mode: "restore-drill",
      instance: { id: placed.id, proxmox_node: placed.proxmox_node, proxmox_vmid: placed.proxmox_vmid },
      drill,
      stdout: redactHostOutput(result.stdout ?? "", 6000),
      stderr: redactHostOutput(result.stderr ?? "", 6000),
    };
    if (!result.ok || !drill?.pass) {
      return apiError(result.error ?? "restore drill failed", 500, undefined, payload, {
        source: LOG_SOURCE, route: ROUTE, failureType: "daily_instance_backup_restore_drill_failed", logLevel: "warn",
      });
    }
    return apiSuccess({ ok: true, ...payload });
  }

  // Run a single candidate synchronously (manual smoke test / on-demand backup).
  if (manualAction === "run-one") {
    const row = candidates[0];
    if (!row) return apiSuccess({ ok: true, mode: "run-one", candidates: 0 });
    const hostEnv = resolveProxmoxHostEnv(
      { hostId: null, hostSlug: row.proxmox_node!, envPrefix: null, failClosed: true },
      process.env
    );
    const result = await runProxmoxHostScript(
      buildRunScript(row, deriveResticPassword(row.id), true),
      hostEnv,
      { timeoutMs: HOST_BACKUP_TIMEOUT_MS }
    );
    const payload = {
      mode: "run-one",
      candidate: { id: row.id, proxmox_node: row.proxmox_node, proxmox_vmid: row.proxmox_vmid, resource_tier: row.resource_tier },
      stdout: redactHostOutput(result.stdout, 12000),
      stderr: redactHostOutput(result.stderr, 12000),
    };
    if (!result.ok) {
      return apiError(redactHostOutput(result.error ?? result.stderr ?? "run-one failed"), 500, undefined, payload, {
        source: LOG_SOURCE, route: ROUTE, failureType: "daily_instance_backup_run_one_failed", logLevel: "warn",
      });
    }
    // Manual backup succeeded — advance the rotation cursor like the batch path.
    await stampBackupCursor(row.id);
    return apiSuccess({ ok: true, ...payload });
  }

  if (!enabled) {
    if (!manualAction) {
      await recordCronHeartbeat("daily-instance-backups", { ok: true, detail: "Disabled by configuration" });
    }
    return apiSuccess({
      ok: true,
      mode: "dry_run",
      candidates: candidates.length,
      batchSize,
      tiers,
      sample: candidates.slice(0, 10).map((row) => ({
        id: row.id,
        proxmox_node: row.proxmox_node,
        proxmox_vmid: row.proxmox_vmid,
        resource_tier: row.resource_tier,
      })),
    });
  }

  const results = {
    candidates: candidates.length,
    backedUp: 0,
    failed: 0,
    // `host` is carried so the ops event below can NAME the failing PVE host.
    // Without it an env-drifted host is invisible: the only place its identity
    // appears is the thrown Error's message, and the event maps to {id, reason}.
    perInstance: [] as Array<{
      id: string;
      ok: boolean;
      host?: string | null;
      reason?: string;
      message?: string;
    }>,
  };

  const byHost = new Map<string, BackupCandidate[]>();
  for (const row of candidates) {
    const host = row.proxmox_node!;
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host)!.push(row);
  }

  async function processCandidate(row: BackupCandidate): Promise<void> {
    try {
      // resolveProxmoxHostEnv is fail-closed and THROWS when a host slug has no
      // matching PROXMOX_<SLUG>_* overrides — i.e. whenever a PVE host's Vercel
      // env drifts. It MUST be inside the try. Outside it, every candidate on
      // that one host became an unhandled rejection, and under Promise.all the
      // first one aborted the ENTIRE fleet batch: the route 500'd, so the
      // failure ops event AND the dead-man heartbeat below were both skipped.
      // Per-instance restic backups then stopped for every OTHER host too, with
      // nothing naming the host at fault. Inside the try it is one instance's
      // failure, attributed to its host, and the sweep carries on.
      const hostEnv = resolveProxmoxHostEnv(
        { hostId: null, hostSlug: row.proxmox_node!, envPrefix: null, failClosed: true },
        process.env
      );
      const result = await runProxmoxHostScript(
        buildRunScript(row, deriveResticPassword(row.id), true),
        hostEnv,
        { timeoutMs: HOST_BACKUP_TIMEOUT_MS }
      );
      if (!result.ok) {
        results.failed += 1;
        results.perInstance.push({
          id: row.id,
          ok: false,
          host: row.proxmox_node ?? null,
          reason: "host_script_failed",
          message: redactHostOutput(result.error ?? result.stderr ?? "unknown error"),
        });
        log.warn("daily instance backup failed", {
          source: LOG_SOURCE,
          route: ROUTE,
          failureType: "daily_instance_backup_failed",
          instanceId: row.id,
          proxmox_node: row.proxmox_node,
          proxmox_vmid: row.proxmox_vmid,
          message: result.error ?? result.stderr ?? "unknown error",
        });
        // Advance the cursor even on failure so a perpetually-failing row
        // rotates to the back rather than starving the rest of the fleet.
        await stampBackupCursor(row.id);
        return;
      }
      results.backedUp += 1;
      results.perInstance.push({ id: row.id, ok: true, host: row.proxmox_node ?? null });
      // Advance the rotation cursor so the next run moves on to the next-oldest
      // cohort rather than re-backing-up this row. Best-effort.
      await stampBackupCursor(row.id);
    } catch (err) {
      results.failed += 1;
      results.perInstance.push({
        id: row.id,
        ok: false,
        host: row.proxmox_node ?? null,
        reason: "exception",
        message: err instanceof Error ? err.message : String(err),
      });
      log.error("daily instance backup threw", err, {
        source: LOG_SOURCE,
        route: ROUTE,
        failureType: "daily_instance_backup_threw",
        instanceId: row.id,
        proxmox_node: row.proxmox_node,
      });
      // Advance the cursor even when the backup throws so a row that errors
      // every run doesn't permanently starve the rest of the fleet.
      await stampBackupCursor(row.id);
    }
  }

  // One host's instances run serially (avoid IO/network contention); hosts in parallel.
  //
  // allSettled, not all: processCandidate is now fully defensive, but one
  // unexpected throw would otherwise reject the whole batch -> 500 the tick ->
  // skip both the failure ops event and the dead-man heartbeat below, so a
  // crash would also silence the watchdog that is supposed to notice the crash.
  // Record a rejected lane against its host and still finish the sweep.
  const lanes = Array.from(byHost.entries());
  const laneOutcomes = await Promise.allSettled(
    lanes.map(async ([host, rows]) => {
      // Trim orphan mirrors first so a disk-pressured host frees space BEFORE its
      // backups run (and hit the disk-headroom guard). Best-effort — never blocks.
      await reconcileHostMirrors(host);
      for (const row of rows) await processCandidate(row);
    })
  );
  laneOutcomes.forEach((outcome, index) => {
    if (outcome.status === "fulfilled") return;
    const [host, rows] = lanes[index];
    results.failed += 1;
    results.perInstance.push({
      id: `host:${host}`,
      ok: false,
      host,
      reason: "host_lane_threw",
      message: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
    });
    log.error("daily instance backup host lane threw", outcome.reason, {
      source: LOG_SOURCE,
      route: ROUTE,
      failureType: "daily_instance_backup_host_lane_threw",
      proxmox_node: host,
      laneCandidates: rows.length,
      errorName: outcome.reason instanceof Error ? outcome.reason.name : typeof outcome.reason,
    });
  });

  // Surface failures: previously a partial/total backup failure returned HTTP
  // 200 with no ops-event and no heartbeat, so a silently-broken paid-tenant
  // backup pipeline (master key rotated, Storage Box full) looked healthy. Emit
  // a warn event when any instance failed. Best-effort. Mirrors daily-vm-backups.
  if (results.failed > 0) {
    await reportOpsEvent({
      source: "cron.daily_instance_backups_failed",
      severity: "warn",
      title: `Daily instance backups: ${results.failed} of ${results.candidates} failed`,
      message:
        `daily-instance-backups completed with ${results.failed} failed and ${results.backedUp} ` +
        `succeeded out of ${results.candidates} candidate(s). Paid-tenant granular backups may be ` +
        `missing for the failed instances — check the per-instance reasons, the restic master key, ` +
        `and the Storage Box.`,
      route: ROUTE,
      metadata: {
        candidates: results.candidates,
        backed_up: results.backedUp,
        failed: results.failed,
        // Name the hosts, not just the instances: a fail-closed env drift on one
        // PVE host fails every candidate on it, and `failed_hosts` makes that
        // pattern legible at a glance instead of reading N instance ids.
        failed_hosts: Array.from(
          new Set(results.perInstance.filter((r) => !r.ok).map((r) => r.host).filter(Boolean))
        ),
        failed_instances: results.perInstance
          .filter((r) => !r.ok)
          .map((r) => ({ id: r.id, host: r.host ?? null, reason: r.reason, message: r.message })),
      },
    });
  }

  // Dead-man heartbeat: the sweep ran to completion (per-instance failures are
  // recorded in `results`, not a route-level failure). Best-effort.
  await recordCronHeartbeat("daily-instance-backups");

  return apiSuccess({
    ok: results.failed === 0,
    mode: "applied",
    reconciledMirrors: reconciledRemoved,
    reconciledFreedMb: reconciledFreedMb,
    ...results,
  });
}

export async function GET(req: NextRequest) {
  return handle(req);
}

export async function POST(req: NextRequest) {
  return handle(req);
}
