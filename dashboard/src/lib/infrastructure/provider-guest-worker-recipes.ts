import "server-only";

import { z } from "zod";

/** Retained control protocols, not a list of installable releases. Never point
 * an old entry at new bytes: active operations must keep their original worker.
 * Recovery executes only that already-installed, root-owned file; it does not
 * download, upgrade, reinstall or substitute a current installer. Add a new
 * reviewed entry when the worker changes, retaining previous entries for any
 * outstanding operation. The pre-worker 2026.08.27.4 release is not supported.
 */
const recipes = Object.freeze({
  "2026.08.28.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "87da03b5baf6149c4035511b9e8d0aa1ac3d03dc3f628a1e4422953135324759",
    workerSize: 18516,
  }),
  "2026.08.28.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "49638f6e93d98ac6edfce3d30931ac69f9bfdcf80b10cb4939f30e07fe76a1db",
    workerSize: 18538,
  }),
  "2026.08.28.3": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "cd18e41bdc1af2ed8fce8b7f09caf33eff06655196720096c5dce7159b33a1d1",
    workerSize: 18554,
  }),
  "2026.08.28.4": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "7de7080b5c26ceda3beaed9af564b84ac8ae28c95fe20a9deb6caa0205923af6",
    workerSize: 18570,
  }),
  "2026.08.29.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "9eb0a6ebf2b0b0f6afae24b63527ad8a3a85f792e42a18bb3dc634ddfd59820f",
    workerSize: 18586,
  }),
  "2026.08.29.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "1e26ee7ad1000edab27e832a514ae09d50850adb369e90eacf20aca9cd0a4329",
    workerSize: 18602,
  }),
  "2026.08.29.3": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "e35e7aa7c414a6645959bfb7a365057db531795c4ded0e85d928ac6fdcf262f2",
    workerSize: 18618,
  }),
  "2026.08.29.4": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "65e6e7f22c65f6df83b89e89467995ca0690f1718c377cb2a337647c82526962",
    workerSize: 18634,
  }),
  "2026.08.29.5": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "cc19bdfefe480d3e6afbe8171777ab4922724ded96487146a77a8b3d34997f25",
    workerSize: 18650,
  }),
  "2026.08.30.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "f1bf86424042f7cc476752bbc52a810ce2700bae8fb5789aa2be1059a25a3deb",
    workerSize: 18666,
  }),
  "2026.08.30.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "18f906ced47982c3baeaaa0979311b095c598ac87c8fe521fa5e65d00d99e526",
    workerSize: 18682,
  }),
  "2026.08.31.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "44d196e0e34a42451bf36ecd7b15f645782de0ea6c64ba52c9f243ae65dc48bf",
    workerSize: 18698,
  }),
  "2026.08.31.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "5b6c1444666868e4c8b9f49dcbd54cb8a05e37d7d216577fa7129e559b64115b",
    workerSize: 18714,
  }),
  "2026.08.31.3": Object.freeze({
    protocol: "v1" as const, // Public server dispatch remains v1; guest v2 is staged.
    workerSha256: "61229d0fa5a6383ab42f3a77967d0db9bcc2a5242eba91e900c4851b2a3f2b9f",
    workerSize: 27894,
  }),
  "2026.08.31.4": Object.freeze({
    protocol: "v1" as const, // Public server dispatch remains v1; guest v2 is staged.
    workerSha256: "431fec069ebcb7a2187765825c9b3c699c4f5d187e38cab33358bacdd680a35e",
    workerSize: 27894,
  }),
  "2026.09.01.1": Object.freeze({
    protocol: "v1" as const, // Same wire protocol; native release identity advances with the bundle.
    workerSha256: "fcf95d49abe3b8f28192dcbcd35227f14af940149c16f863535aa726b47b7e9d",
    workerSize: 27894,
  }),
  "2026.09.01.2": Object.freeze({
    protocol: "v1" as const, // Same wire protocol; new installs use the bounded desktop installer release.
    workerSha256: "d495e5184484680fe3177ec83c7d2b7a80c7015b2abc8652c9e2364a88ab4c3a",
    workerSize: 27894,
  }),
  "2026.09.01.3": Object.freeze({
    protocol: "v1" as const, // Same wire protocol; immutable desktop proofs now live outside broker-owned state.
    workerSha256: "b1440898f65a690bb75ffb0a6f5a49a9387d0a4945ca2fee4c2e7151f2284661",
    workerSize: 27894,
  }),
  "2026.09.01.4": Object.freeze({
    protocol: "v1" as const, // Same wire protocol; remote desktop now waits for the protected HTTP contract.
    workerSha256: "147c001678b68dd7bb7ff1a4a8d77f1b147d24f41fce62ea77c3f8c2306cbeff",
    workerSize: 27894,
  }),
  "2026.09.01.5": Object.freeze({
    protocol: "v1" as const, // Same wire protocol; Selkies authentication is now explicitly enabled.
    workerSha256: "5ccb09c1b4977a5f176a05188ccd6f841bb7036fc820752b047d7c6d3a77b0bd",
    workerSize: 27894,
  }),
  "2026.09.01.6": Object.freeze({
    protocol: "v1" as const, // Same wire protocol; desktop container inspection now converges before admission.
    workerSha256: "3a2bb5ca402e4dc4b28e1799446e97a91ded306a10bbb74d36077278f7d79691",
    workerSize: 27894,
  }),
  "2026.09.01.7": Object.freeze({
    protocol: "v1" as const, // Same controller protocol; the bundle adds named-access native Proxmox composition.
    workerSha256: "b0d12a6f8325c98a4631c1271691133bba8b61a70d77098cd86d762ab0add260",
    workerSize: 27894,
  }),
  "2026.09.01.8": Object.freeze({
    protocol: "v1" as const, // Same controller protocol; the bundle adds fail-closed rolling desktop leases.
    workerSha256: "727cb210537ade86c19498283eda3d4f455f3441be48cdde9a3fcdab686c9e27",
    workerSize: 27894,
  }),
  "2026.09.01.9": Object.freeze({
    protocol: "v1" as const, // Same controller protocol; the bundle adds sanitized browser frame timing.
    workerSha256: "cb3e1d5e37cc911dacb8b2abd2cd9ec19acec496848c9e0446efeec82496b598",
    workerSize: 27894,
  }),
  "2026.09.02.1": Object.freeze({
    protocol: "v1" as const, // Same controller protocol; the bundle adds a root-only native Proxmox handoff.
    workerSha256: "9691412a3df12b86d94e68cdfadaaaef7ffabae03ed8098f2485efc5f2b5cbc3",
    workerSize: 27894,
  }),
  "2026.09.02.2": Object.freeze({
    protocol: "v1" as const, // Same controller protocol; Proxmox guest SSH is now VMID-key-bound.
    workerSha256: "7c4b351206d56e891111c382afe2470f1132da8589fc3183558aeab88f522be9",
    workerSize: 27894,
  }),
  "2026.09.02.3": Object.freeze({
    protocol: "v1" as const, // Same controller protocol; every guest lifecycle SSH path is VMID-key-bound.
    workerSha256: "fb398fce45a9f22ce33294501d0a619bc959724e9897371f3a41d27344050946",
    workerSize: 27894,
  }),
  "2026.09.02.4": Object.freeze({
    protocol: "v1" as const, // Same controller protocol; QGA bootstrap is operation-scoped and deterministic.
    workerSha256: "2917fdf315f483ae54102ea12c46f5fd152f84f01265ef1beaf315cf8e6fa107",
    workerSize: 27894,
  }),
  "2026.09.02.5": Object.freeze({
    protocol: "v1" as const, // Same controller protocol; only public documentation identities changed.
    workerSha256: "9a3f513f41824d0faaa0c43442fdd95b0a969f0c767e2f754c1ada933743775a",
    workerSize: 27894,
  }),
  "2026.09.02.6": Object.freeze({
    protocol: "v1" as const, // Same protocol; source-safe defaults and controller identity are republished immutably.
    workerSha256: "28c1c42ae57af01ee68311a3b8c74d63e005709450ad21728075dee6de175474",
    workerSize: 27894,
  }),
  "2026.09.02.7": Object.freeze({
    protocol: "v1" as const, // Same protocol; source-only provenance identity is republished immutably.
    workerSha256: "784570b19e23fc42d8f038c5e2b9f085da9d58dc2cac3a0da397af1a745fcd23",
    workerSize: 27894,
  }),
  "2026.09.02.8": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; Linux Desktop remains Proxmox-only.
    workerSha256: "6bb135af6d0f73cda26b1036ab6f20e8f5bc1921b32201d05ce32beeac7b54b9",
    workerSize: 27894,
  }),
  "2026.09.03.1": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; plain Linux Desktop no longer clones an agent distribution.
    workerSha256: "6698a51bb267ad2c72380acc779867a74ab81150028f437fef7dc35945704522",
    workerSize: 27894,
  }),
  "2026.09.03.2": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; use the current pullable CPU-capable Selkies image.
    workerSha256: "6791f09fe1f1eb5ede419cd24b533dc54a4664d28288a1b1e4f458deb6638767",
    workerSize: 27894,
  }),
  "2026.09.04.1": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; desktop handoff now forwards container resizes.
    workerSha256: "eb6f6bff8bddf24a468ea3b1bb2cd5a3a8b65b4743947e5cc186f4bc80451410",
    workerSize: 27894,
  }),
  "2026.09.04.2": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; desktop reinstall now rotates active service state.
    workerSha256: "c2ddc4a0af95d2c71eecbaa7e4cc67870a785a3b424c25b8d7b3b4c4eb3ad4ba",
    workerSize: 27894,
  }),
  "2026.09.04.3": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; managed desktop handoff now traverses control protection.
    workerSha256: "1627209190ae22104d8586d1c8a3ed8c32752cbd0aa89e4111f7d6426b713461",
    workerSize: 27894,
  }),
  "2026.09.04.4": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; desktop viewport changes now propagate without reconnecting.
    workerSha256: "dfce5072898ad08ed36b16654a6ccfe3dd9493fd35ece6e7c3bd769f39c0a441",
    workerSize: 27894,
  }),
  "2026.09.05.1": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; Linux Desktop maps its contained workspace writer to bux.
    workerSha256: "359340357c88107844ae79a9751ce9b9563125a5414f781d7bcdd9efb42c9cec",
    workerSize: 27894,
  }),
  "2026.09.05.2": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; the pinned desktop identity derivation preserves exact special modes.
    workerSha256: "e46522bb53105fa92178499dea8f81a7aeb86a369f538381ca97fcb3c25dfed8",
    workerSize: 27894,
  }),
  "2026.09.05.3": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; selected desktop-image symlinks retain their mapped identity.
    workerSha256: "1e474c8fd0590c0442481cdf6cad2e25c96c6c40f945c90277fe52d1889d58e8",
    workerSize: 27894,
  }),
  "2026.09.05.4": Object.freeze({
    protocol: "v1" as const, // Same provider protocol; each browser desktop handoff now has isolated media authority.
    workerSha256: "77e03fec7702990792c4210f9e8ca4f701780b62e71aa3b736c938912f7cb0ae",
    workerSize: 27894,
  }),
  "2026.09.05.5": Object.freeze({
    protocol: "v1" as const, // Installer-only desktop geometry alignment; session protocol unchanged.
    workerSha256: "bbf88b8f971e1166c29152a581a8caa4a4ea590caea134d655ab340cb8b833ad",
    workerSize: 27894,
  }),
  "2026.09.05.6": Object.freeze({
    protocol: "v1" as const, // Legacy entrypoint retained; private desktop v3 has separate authority.
    workerSha256: "69d9f21cfb5e592ce1d0fa2f587cb22812c6bb7e9543fa7233780910951b4a42",
    workerSize: 44874,
  }),
  "2026.09.05.7": Object.freeze({
    protocol: "v1" as const, // Public desktop proxy preserves broker framing authority.
    workerSha256: "3bc2aca851d67270b801e0885ac161c4cd71d274bc74ead91732f7a5e786bbd0",
    workerSize: 44822,
  }),
  "2026.09.05.8": Object.freeze({
    protocol: "v1" as const, // Desktop v3 has a separate bounded cold-start deadline.
    workerSha256: "b0a63fa4dd0f077d71e86bcdef4e7c7f46ecd15a1ac45d8479fdecf7ba94b12f",
    workerSize: 45185,
  }),
  "2026.09.05.9": Object.freeze({
    protocol: "v1" as const, // Desktop installs the separate scoped workspace gateway.
    workerSha256: "fc03785b18ddc8681a868c6cd7e6e1cda8b2fed97971af0909eb148c92db04d4",
    workerSize: 45185,
  }),
  "2026.09.05.10": Object.freeze({
    protocol: "v1" as const, // Desktop Node extraction retains root ownership and pinned modes.
    workerSha256: "b0838bdc61079929144590cc8f606f2ad22db35d4fa9062920548884d92f032c",
    workerSize: 45187,
  }),
  "2026.09.06.1": Object.freeze({
    protocol: "v1" as const, // Native editor lifecycle assets; retained workers remain version-bound.
    workerSha256: "0479130b44b65eb4d41e6c35a076ae119da81057589fa1ea1587fc110b06db8e",
    workerSize: 45185,
  }),
  "2026.09.06.2": Object.freeze({
    protocol: "v1" as const, // Optional pinned desktop image; retained workers stay sealed.
    workerSha256: "2e60747237245c7e71912851a11992b7768ef7c99986d2bb52f35360cf1c6711",
    workerSize: 45185,
  }),
  "2026.09.06.3": Object.freeze({
    protocol: "v1" as const, // Correct GNU exclusive archive creation; retained workers stay sealed.
    workerSha256: "19b21b088b11eef767673001117afb4987d2de28600a4c1fb7dffe3c44840a52",
    workerSize: 45185,
  }),
  "2026.09.06.4": Object.freeze({
    protocol: "v1" as const, // Include untagged prepared images; retain earlier workers unchanged.
    workerSha256: "ce7b372f50ce3aa27bc1efa8fe1a08167ff477cec381a4ef9f93142c1e8b832e",
    workerSize: 45185,
  }),
  "2026.09.07.1": Object.freeze({
    protocol: "v1" as const, // Pin 96 DPI for browser-sized desktop frames and publish the matching release identity.
    workerSha256: "6f339cc13dbf252847a68588c01d399b7b25f304e0eceb75ebaaad8d9e3f006f",
    workerSize: 45185,
  }),
  "2026.09.08.1": Object.freeze({
    protocol: "v1" as const, // Add HQ-first and Performance stream profiles; retained workers remain sealed.
    workerSha256: "470f8a12f749f4d656eade252e92b7ebcc20c1ee80338e0414782eac1572ad41",
    workerSize: 45185,
  }),
  "2026.09.08.2": Object.freeze({
    protocol: "v1" as const, // Bind the selected stream profile before first frame; retained workers remain sealed.
    workerSha256: "2608c41336fba9e253572e9ebb8561c6f86401899bcfb5bf8b962e3ec84588f1",
    workerSize: 45185,
  }),
  "2026.09.08.3": Object.freeze({
    protocol: "v1" as const, // Remove one redundant handoff authorization round trip; retained workers remain sealed.
    workerSha256: "fb12467a5f09f81d6d117e246c3d98b74ec7b9c5e41d86b57578d9df9954c14b",
    workerSize: 45185,
  }),
  "2026.09.15.1": Object.freeze({
    protocol: "v1" as const, // Same provider worker; the host release adds a separately gated Windows installer capability.
    workerSha256: "fb12467a5f09f81d6d117e246c3d98b74ec7b9c5e41d86b57578d9df9954c14b",
    workerSize: 45185,
  }),
  "2026.09.15.2": Object.freeze({
    protocol: "v1" as const, // Same provider worker; host capacity admission changes only Proxmox lifecycle behavior.
    workerSha256: "fb12467a5f09f81d6d117e246c3d98b74ec7b9c5e41d86b57578d9df9954c14b",
    workerSize: 45185,
  }),
  "2026.09.21.1": Object.freeze({
    protocol: "v1" as const, // Admit the new immutable bundle identity; runtime behavior is otherwise retained.
    workerSha256: "f88d2e5482128f1a7ceed5240c7bfd54694d0b6de2e186e215a418b5cc3b002a",
    workerSize: 45185,
  }),
  "2026.09.22.1": Object.freeze({
    protocol: "v1" as const, // Admit the new immutable bundle identity; the agent-run reporter is installed only on Proxmox Claude Code/Codex guests.
    workerSha256: "69f92695647a5eca6c4a1074d61bbaf233450111b9694ffc1a7464a188079744",
    workerSize: 45185,
  }),
  "2026.09.22.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; only the release version strings change.
    workerSha256: "6e00f1968087325f137e565433359b249f12475a8eaecc9ba3af657d737e29e1",
    workerSize: 45185,
  }),
  "2026.09.24.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds detached chat runs to the guest gateway.
    workerSha256: "d0b33f0520f2e099589a1b31a25899b00fc360cd05d2cedb9d188466383b57ac",
    workerSize: 45185,
  }),
  "2026.09.24.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release keeps agent work running across refreshes, restarts and in-place updates.
    workerSha256: "c0ae874587a3ebb4d0957e3dd95ece96654e561990c96f495074f05072b71f83",
    workerSize: 45185,
  }),
  "2026.09.24.3": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release moves the terminals to sockets and adds attached agents.
    workerSha256: "f1dded06ac1c7660d29e51552112dad37cc9ba0d89442ecdc4cfbf5452c76273",
    workerSize: 45185,
  }),
  "2026.09.24.4": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release counts socket clients before restarting a terminal and never falls back to its port.
    workerSha256: "24ce646e64b79de0e7b54971f9c3127628d9ec7755919036e6ff11c11db65042",
    workerSize: 45185,
  }),
  "2026.10.07.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the optional Claude app helper for Ubuntu Desktop computers and moves the Claude Code CLI pin.
    workerSha256: "b56564d16fcf745ad9ef992f6bef7d5dca2c44a8b91a460789643e5f713b9abc",
    workerSize: 45185,
  }),
  "2026.10.20.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the owned DeepSeek runtime update and splits the runtime updater's guest half into its own file.
    workerSha256: "cbc2bd904b93b5d31311bc68a9506775dafeece64a95d6e6205d8425d1e1d4bc",
    workerSize: 45185,
  }),
  "2026.10.20.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the Aeon dashboard, OpenClaw and Agent Zero app updater and moves the Agent Zero image pin.
    workerSha256: "459b4bebc712be048d5c250ac6ea8a98a355d2c0b3c0dfe3209fe659c5f14c9e",
    workerSize: 45185,
  }),
  "2026.11.03.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the desktop clipboard switch and Code tab backup to the Claude app helper and turns the agent browser's sandbox back on.
    workerSha256: "5f30e02197d1daca7530ccd12610cdeea568aa0399a37ce1ff4a7a332ee89919",
    workerSize: 45185,
  }),
  "2026.11.10.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release hardens first launch and start against slow networks (apt lock, retries, bounded SSH steps) and adds the "Looking after this computer" guidance to the agent system prompts.
    workerSha256: "1d07dd4c82c14bf566837c9c87a3b7389881cba49342557f41222a8dc78590d7",
    workerSize: 45185,
  }),
  "2026.11.10.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release has the installer point Claude Code at Hivra credits through its own settings.json env (configure_claude_managed_model).
    workerSha256: "edfebf2b849a397c9f26a27e3020e855c7b5ba974f08e5b7e144c8ca6cfc75ad",
    workerSize: 45185,
  }),
  "2026.11.10.3": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release carries the Codex sign-in freshness fix in the computer's chat page (hivra-chat/server.js).
    workerSha256: "a8459abda395b12e2113fc7fbb4347a5ef050e8f141a3a8f1910f34ad42690c1",
    workerSize: 45185,
  }),
  "2026.11.10.4": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the desktop-free linux-server kind to the guest and host scripts. The worker only advances its release labels.
    workerSha256: "bf584e9d5eb7eea01ba5542d83722f245d527de4d6a1a21177af4eea33256c69",
    workerSize: 45185,
  }),
  "2026.11.10.5": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release gives DeepSeek Harness its launch-time model in the guest and host scripts. The worker only advances its release labels.
    workerSha256: "8fe3d90ebcae733730bf094f7c062ba99557b6c7b3c1ea8d5604dfac1c55a35d",
    workerSize: 45185,
  }),
  "2026.11.11.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release gives the agent's browser a clean view (keeper, managed policy, pinned Chrome) on new computers and through the runtime update. The worker only advances its release labels.
    workerSha256: "5be0eedad458669ea8efba8d5a42f4263d94cb778d93b90b5330c9da6854cf02",
    workerSize: 45185,
  }),
  "2026.11.11.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release moves the agent's pinned Chrome (chrome-pin.json) on new computers and through the runtime update. The worker only advances its release labels.
    workerSha256: "5cb9d2fa1659860d7a87bc0fce6812e2bf657d6e0aac887506e65aae6a3f4e16",
    workerSize: 45185,
  }),
  "2026.11.11.3": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release makes the chat's reasoning effort real in the gateway (server.js), on new computers and through the runtime update. The worker only advances its release labels.
    workerSha256: "1686c9fd7a69213565cc8adec37f978a42b2d04a50b480d1801b361e0a4f7ce3",
    workerSize: 45185,
  }),
  "2026.11.11.4": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the official Hermes Agent as a computer kind (installer, gateway proxy, update), on new computers and through the runtime update. The worker only advances its release labels and learns the kind.
    workerSha256: "5468a8903917bd64c57f065dba5b89fd1c5ca131ecfd9015507dde33180075b6",
    workerSize: 45195,
  }),
  "2026.11.11.5": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release runs the Hermes gateway (scheduled tasks and chat channels) on Hermes computers, at launch and through the runtime update. The worker only advances its release labels.
    workerSha256: "a0c9fee41a68a6a73b3282c882673fe34fd3902da6cedb90febb3adfaa58d242",
    workerSize: 45195,
  }),
  "2026.11.11.6": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release installs the libatomic1 OS library before Hermes's own installer so its Node.js steps succeed on the Ubuntu image. The worker only advances its release labels.
    workerSha256: "b053788bb30f0faaab1543510683987fbb2628f775436f311ec588e3235779af",
    workerSize: 45195,
  }),
  "2026.11.11.7": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release serves Hermes's own Desktop Webapp at /hermes (the box gateway, guest installer and Update Hermes change). The worker only advances its release labels.
    workerSha256: "ee41d3606f887223a35a8c3845c5560cabd486372cb4e7717f63d384ef0c48b2",
    workerSize: 45195,
  }),
  "2026.11.12.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release lets Hivra read and set Hermes's own model through Hermes's CLI (the box gateway changes). The worker only advances its release labels.
    workerSha256: "9abab12289cd7978348324e16278019d4668e521405d1e180d7c4dd3011427cf",
    workerSize: 45195,
  }),
  "2026.11.12.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the guest git guard that keeps Claude Code's local approvals file out of commits (the guest installer changes). The worker only advances its release labels.
    workerSha256: "279c849b8ee4720a70d3509c453984f7098e6504cf2ac333f055201bfee9cf61",
    workerSize: 45195,
  }),
  "2026.11.12.3": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds Hermes restore points to the box gateway (/api/restore-points). The worker only advances its release labels.
    workerSha256: "ccd68eccf4a4a25c88f67d88c9688244ae4b8adf0f6fa31b737436944954af94",
    workerSize: 45195,
  }),
  "2026.11.12.4": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds OpenBot (CopilotKit) as an agent kind. The worker accepts the kind and advances its release labels.
    workerSha256: "ed590be9e1dde134bdba172cea0f182f2c1ab0b6e0681cd8e128257878b4024a",
    workerSize: 45206,
  }),
  "2026.11.12.5": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds Nuphos as an agent kind. The worker accepts the kind and advances its release labels.
    workerSha256: "6900bb616ab7449874567c8ed33f780dc8a6fce571786f1fd5cd468d29899a92",
    workerSize: 45216,
  }),
  "2026.11.13.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release ships the host wake proxy as inert host files. The worker only advances its release labels.
    workerSha256: "3177774e1a7a6ea88f95362ba4f7a167f53636525ef03beb96c105a2d55eb052",
    workerSize: 45216,
  }),
  "2026.11.13.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release teaches the start helper about host ingress. The worker only advances its release labels.
    workerSha256: "5f3df66045f47cbf8fc303f7ae094f8403615d78657a888028c8faa31cc87a37",
    workerSize: 45216,
  }),
  "2026.11.13.3": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release lets the host wake proxy call Hivra with a host credential. The worker only advances its release labels.
    workerSha256: "4c8558bea03db55790d1d4bfc086f52bf39ba2eed07425a2b183a57776c58954",
    workerSize: 45216,
  }),
  "2026.11.13.4": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release teaches the host wake proxy client wakes and ships the host wake doorbell as inert host files. The worker only advances its release labels.
    workerSha256: "b16aec8710cb07252e0e20919a3c71273664f7f983acb9d1bf7921ce3829d66f",
    workerSize: 45216,
  }),
  "2026.11.13.5": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release teaches the host wake doorbell Discord. The worker only advances its release labels.
    workerSha256: "dac65199affccaf5ed37a46a4ac8651384cffe04b15a4901acd697b17cb30b10",
    workerSize: 45216,
  }),
  "2026.11.13.6": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release hardens the host wake proxy, the doorbell and their units. The worker only advances its release labels.
    workerSha256: "2e3996e3ce750eb2be92b7ae2f168b94c2951db333b913fcb3f99d6a830c6ab1",
    workerSize: 45216,
  }),
  "2026.11.14.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release ships box connect grants for external app sign-in. The worker only advances its release labels.
    workerSha256: "1187804561d2293138eda8162f23f4ce4f35e5fa86c9171c1b35a6f3254d789a",
    workerSize: 45216,
  }),
  "2026.11.15.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release serves Agent Zero's pinned app document through the newer splash layout. The worker only advances its release labels.
    workerSha256: "48b7c4637d228f9bff6e909dfa996f0822172e560194e78bf79be21d9f6fd635",
    workerSize: 45216,
  }),
  "2026.11.15.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the box state-import routes (import-state.cjs) and raises the manifest cap one file for it.
    workerSha256: "3554ebbcc4a6e92eac4b5850937ba1179c590db300e4071156922d52aa6a6fbb",
    workerSize: 45216,
  }),
  "2026.11.15.3": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release holds agent-app surfaces as updating when their own self-updater or a crash window drops the port. The worker only advances its release labels.
    workerSha256: "15f088a03b0101a20d1bf283f6eecf77076267c9da9af7a7e44fc6ad0075039d",
    workerSize: 45216,
  }),
  "2026.11.15.5": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release stops qm start inheriting the allocation and lifecycle lock fds into the kvm child. The worker only advances its release labels.
    workerSha256: "b33ef4105e8f50a52f74f490e59484e22d006d2acd7aab7c6b05ff8fdde46196",
    workerSize: 45216,
  }),
  "2026.11.15.6": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the box-side surface watchdog (and disables legacy bux-browser-keeper on browserless kinds) and raises the manifest cap two files for it and the service unit. The worker only advances its release labels.
    workerSha256: "977d88f7fdcd9d03c9814c5facaf13511e0bc43f0e81642990d4d0d5fb86a2eb",
    workerSize: 45216,
  }),
  "2026.11.15.7": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release serves Agent Zero plugin web UI module imports under /usr/plugins and moves the pinned Agent Zero image to v2.15. The worker only advances its release labels.
    workerSha256: "e58572e0b21dc0d1a80dab7fa550a970da6d6d480460c89b6e068493b6cfcbd5",
    workerSize: 45216,
  }),
  "2026.11.15.8": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; production's Agent Zero hotfix seeds Agent Zero's login and managed model into /a0/usr/.env (the 2026.11.17.3 fix, cut from 2026.11.15.7). The worker only advances its release labels.
    workerSha256: "061138439c1b4ce7f4730c3baa92125dd92973a827c5acbc9a9b6604aab4cd89",
    workerSize: 45216,
  }),
  "2026.11.17.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release drops Hivra's agent version pins (a launch installs upstream's newest release and only the owner's Update moves it). The worker only advances its release labels.
    workerSha256: "7e7628ffc80574698f0f322c5ac7d6039cd05f65332512513ac0dfc6bc6a0142",
    workerSize: 45216,
  }),
  "2026.11.17.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release stops Hivra's background reads (X-Hivra-Background: 1) from counting as use or waking a napped computer in the wake proxy. The worker only advances its release labels.
    workerSha256: "e3462616c9faff5c9abe3675dc87132bb5e3ccfa9c124e027b71a8b1be4aeb1d",
    workerSize: 45216,
  }),
  "2026.11.17.3": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release seeds Agent Zero's login and managed model into the settings file current images read (/a0/usr/.env). The worker only advances its release labels.
    workerSha256: "fb33441ca6bf84fc44b02deed696d00be20aed89818522125fa5f9713659ad74",
    workerSize: 45216,
  }),
  "2026.11.17.4": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release lets OpenClaw 2026.11.5+ and current Aeon launch (the gateway drops forwarded headers on /openclaw; Aeon keeps its own Next config). The worker only advances its release labels.
    workerSha256: "99ca7ca23efc42959b52b1fc68b79356b64b4339891984c1832bb5553c8b0b7d",
    workerSize: 45216,
  }),
  "2026.11.17.5": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release hardens hivra-tg-apply against symlink redirection of its root write (stages in the root-only parent and renames into place). The worker only advances its release labels.
    workerSha256: "f7f00f36160d81d77cd13ba82a4ef7df7fa1858952c2b535a91ea7391b36cd0c",
    workerSize: 45216,
  }),
  "2026.11.17.6": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release seeds current Agent Zero's model preset so a managed-Venice launch has a model. The worker only advances its release labels.
    workerSha256: "6592f2d22b8662d25ff01156ae3e4416e025833bfd709744eb791fbb165e475f",
    workerSize: 45216,
  }),
  "2026.11.17.7": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release serves OpenClaw's Control UI at its own basePath /openclaw. The worker only advances its release labels.
    workerSha256: "3d4ad07770a9a2019744c5237ae7be39dec5dda72e667cd84245b087eabb2928",
    workerSize: 45216,
  }),
  "2026.11.17.8": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release checks OpenClaw's install readiness at its basePath. The worker only advances its release labels.
    workerSha256: "081f86af5dd9f69e3a3460de5482723901ba4bfc28b274a25da32a774d496c48",
    workerSize: 45216,
  }),
  "2026.11.17.9": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release names the provisioning step's own failure message in the host log. The worker only advances its release labels.
    workerSha256: "344588e6dda111c31d9dcfe33fc3b54e56c9f60202255c88719bec558f7fac9e",
    workerSize: 45216,
  }),
  "2026.11.18.1": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release keeps OpenClaw's Venice chat requests inside Venice's schema and lets Aeon keep a newer gh. The worker only advances its release labels.
    workerSha256: "80f9d6f5f345e3231a26f987684c50b9045677d2a6c9694548a8de802ed0b4f0",
    workerSize: 45216,
  }),
  "2026.11.18.2": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release adds the host's empty-computer mode, keeps cloud-init's failure details on the host and starts OpenClaw on Flash. The worker only advances its release labels.
    workerSha256: "aa2d51d05feb79c1c6b8ef1d022ac96eea01e1d6e5eeaf1d5c28b3c48272a6fb",
    workerSize: 45216,
  }),
  "2026.11.18.3": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release installs the guest agent without cloud-init's package module, so a launch no longer depends on the snap store. The worker only advances its release labels.
    workerSha256: "cb246d7154d6266bb49ab9b2f5e1ec626de58f73579e942814f889ba6feaec43",
    workerSize: 45216,
  }),
  "2026.11.18.4": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release turns off Proxmox's first-boot package upgrade, which also refreshed snaps. The worker only advances its release labels.
    workerSha256: "7cd38a8e2709c7d2e65445dbd321f058e8729e9e13a39fa6e83517becd4cc1ad",
    workerSize: 45216,
  }),
  "2026.11.18.5": Object.freeze({
    protocol: "v1" as const, // Same worker protocol; the release lets the A0 CLI reach Agent Zero through the connection service. The worker only advances its release labels.
    workerSha256: "6ce6eff7b17dcb548fb570d853fb079a877ffd4bc500761afecb9fbcfc524f68",
    workerSize: 45216,
  }),
  "2026.11.19.1": Object.freeze({
    protocol: "v1" as const, // Same protocol; only the worker release labels change.
    workerSha256: "cdc33c44d3c9f68ba1f2fd0e0d646737699898613f3b39c9c997f39aed190052",
    workerSize: 45216,
  }),
  "2026.11.20.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "4a5cb535fd278d3a1ee0e112098eb7c3d6e7ecc1a57fd9b71312ee6790e4d21a",
    workerSize: 45216,
  }),
  "2026.11.20.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "f442bd737824fc6e43c4fc37078954f19f8f90762595feb7079cdcf74c04bda3",
    workerSize: 45216,
  }),
  "2026.11.20.3": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "43f957bf282ea01d7eef1f019d285130da35167d4508412f40bc1343e4973f14",
    workerSize: 45216,
  }),
  "2026.11.20.4": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "44e1e6d98cf0f271e587d81e963050e4773497053d12324585a5e46de5c75957",
    workerSize: 45216,
  }),
  "2026.11.20.5": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "af0165e37957ed653691ea5eab4d7e52060f299f04983f7d8fefbb392439793a",
    workerSize: 45216,
  }),
  "2026.11.27.6": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "0c4213acf5812372f865798531e5ee1d7c8edd46e5aeab1114c89dc0792282ec",
    workerSize: 45316,
  }),
  "2026.12.12.1": Object.freeze({ protocol: "v1" as const, workerSha256: "d2158150f3a009237bd18ad90e6445e959d60481c8326fe009889fa38cd94aae", workerSize: 45316 }),
  "2026.12.13.1": Object.freeze({ protocol: "v1" as const, workerSha256: "4203e4de639874322f5a4e41c3680665671065bde2589cd30e46b74b2ca2d033", workerSize: 45316 }),
  "2026.12.16.1": Object.freeze({ protocol: "v1" as const, workerSha256: "b05320ba25b0fbd8b29feb3a690979d4dde2987561d16d8d3a867bababf9d976", workerSize: 45316 }),
  "2026.12.16.2": Object.freeze({ protocol: "v1" as const, workerSha256: "cb289e58275dc60daff2b77022f929b7f3c0270774c57c498ad5b6cd34737d80", workerSize: 45316 }),
  "2026.12.17.1": Object.freeze({ protocol: "v1" as const, workerSha256: "50ff10aebed1160a7b91365b093f4f7d4fb2e9df9653532bcd89ccdb865909ed", workerSize: 45316 }),
  "2026.12.17.2": Object.freeze({ protocol: "v1" as const, workerSha256: "6bd542910e12a4f9415b13973328260103cbac5218a64ada5ab58d5cd3abfcfc", workerSize: 45316 }),
  "2026.12.29.1": Object.freeze({ protocol: "v1" as const, workerSha256: "5192f8cecabfe0395ad892b032674310cec21ede4441a2fe6a3bf22444096eb2", workerSize: 45316 }),
  "2026.12.29.2": Object.freeze({ protocol: "v1" as const, workerSha256: "790791f8c0703b9fccf8d9a9e7f26191e2f67ac69b3e64febd4383a9fa8a05a7", workerSize: 45316 }),
  "2027.01.02.1": Object.freeze({ protocol: "v1" as const, workerSha256: "edff6b1211c1654d4f892b8bfe450fe1364b072db1b62fba8debc33a1eec9d30", workerSize: 45316 }),
  "2026.12.07.1": Object.freeze({ protocol: "v1" as const, workerSha256: "4d59256d6bba59dfdd6ff424ed3e375ea5abc8f724921aa48a066cfa34b4b6df", workerSize: 45316 }),
  "2026.12.03.2": Object.freeze({ protocol: "v1" as const, workerSha256: "a1c76b978de69cea42289fd6c56c8e95f8a722e40bd6f9dbe6f69cfea0c766a9", workerSize: 45316 }),
  "2026.12.03.1": Object.freeze({ protocol: "v1" as const, workerSha256: "5dcb741f1bc050dc70febc3dd9a7bd4fe128a1c47ecaa9f8597c928391b5b9e8", workerSize: 45316 }),
  "2026.12.02.4": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "dbf8ec5cd4a1297c4fa3c56d9a298e553f269dd96c6091ea436562bf2ca5b74d",
    workerSize: 45316,
  }),
  "2026.12.02.3": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "af63fd2048fdf9b6370c8d6ec85cc73c0d465f5e2dd51db3a3ac6374e6ab28e0",
    workerSize: 45316,
  }),
  "2026.12.02.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "98c20072ac9068e3983266b25695cc01bb8f3c877a2a8ab5932ef7db785a90d7",
    workerSize: 45316,
  }),
  "2026.12.02.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "8ad5f1bed390756fde76409488de6676211349f06a6228372b9c0e0f4b81bd31",
    workerSize: 45316,
  }),
  "2026.12.01.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "36a3ca30c88f38f93cfb6189abdbb1c06dcb19be0123b40cf89b8ba130468600",
    workerSize: 45316,
  }),
  "2026.12.01.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "3b5a67ead5e02ba059e448961aae3c06f5b98cc0798fa664a5f26cde5fc8e912",
    workerSize: 45316,
  }),
  "2026.11.30.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "8e78f2298f9c9ca7ad57fcc094ae5b30a2d2f8e3219ebc7c1e15ab267545fdfb",
    workerSize: 45316,
  }),
  "2026.11.29.3": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "883ba7bcb3ed603687a4b08a11edfc40a72ad2adeedd94f203649d8d0e26e3b8",
    workerSize: 45316,
  }),
  "2026.11.29.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "8a0028f08dd9213d885988cbe6b0ac1c5d0395b1e5d8f92c496b4a6ae7684c90",
    workerSize: 45316,
  }),
  "2026.11.29.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "47c67e884c2d48c7c8fb5ce0b240df2b1730c8f60b4c6060f897474b165cb085",
    workerSize: 45316,
  }),
  "2026.11.28.3": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "35c969b349f10848cce7e8e673cd9f26aaffd1467a7c15b6bba30d1bc2a849b9",
    workerSize: 45316,
  }),
  "2026.11.28.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "e2e2e50840f78364472900c1ac606c719e7d3936d04c8551fd46c3098645cb9c",
    workerSize: 45316,
  }),
  "2026.11.28.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "3e6f9d451d2f62e22ccfb71caf98621acc371860f7e2398e7b0d4bc14c72e832",
    workerSize: 45316,
  }),
  "2026.11.27.7": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "80c8befc38189a8fd270a74c39b08cc66d8455f5d43ff0dd46152c7efabce043",
    workerSize: 45316,
  }),
  "2026.11.27.4": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "61cf525c221420fa01bf087c18cb95f7bfcc3006bbb8b08893acbac564b1f695",
    workerSize: 45216,
  }),
  "2026.11.27.5": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "003e9bbb14b4a03fba84f1706ea4f32fd5bf48aadf5686c90a6f7e3fb2d2fb0b",
    workerSize: 45316,
  }),
  "2026.11.27.3": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "0b6bf6d183eb8fd4e7233895e54c663f945572e822cb18c2a886b28d36b588be",
    workerSize: 45216,
  }),
  "2026.11.27.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "f289ca7a1c114b72486dff39b452f46dbeafb94f45e4a900d0e15e5103eb12e8",
    workerSize: 45216,
  }),
  "2026.11.27.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "9fa526b454ab9a0a5295b76b65d0ca4262cafb9a515d4d0c2491cf904012f9f5",
    workerSize: 45216,
  }),
  "2026.11.26.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "768eca1580767f914f95ec0676a1715bce3509a711506036b35a1527abed2165",
    workerSize: 45216,
  }),
  "2026.11.25.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "77090afca3fd59362a6e24ea3b93a8e0d24503e0154bcfb7b9114ef781df4691",
    workerSize: 45216,
  }),
  "2026.11.25.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "65a387bdc781758fb7e613285e26c28a601359fed7d8b54ab66ca0a69bd0d69e",
    workerSize: 45216,
  }),
  "2026.11.23.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "8eada5212e248d3e5fece98a6da57835391811a42a838cfd0d00694d93414bc3",
    workerSize: 45216,
  }),
  "2026.11.22.3": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "8a61b7878efc7fe9a5f293a4c38719db3a21cc6d2bef3f0a88ccf7175ade66c0",
    workerSize: 45216,
  }),
  "2026.11.22.2": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "39f90646e41de5abe69de85735a4c6e31f826fa25c409c731b91a157704cea92",
    workerSize: 45216,
  }),
  "2026.11.22.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "38319c7d3b08c0d0f5374963b0f45a06ffe12daa611d1c6545aae130eb25a1cd",
    workerSize: 45216,
  }),
  "2026.11.21.1": Object.freeze({
    protocol: "v1" as const,
    workerSha256: "267b54f6f297cb96a00965806fceb6e66dd26757cbab3d29e89b244c69f213c7",
    workerSize: 45216,
  }),
});

type Version = keyof typeof recipes;
export const ProviderGuestWorkerVersion = z.enum(Object.keys(recipes) as [Version, ...Version[]]);

export function providerGuestWorkerRecipe(version: Version) {
  return recipes[ProviderGuestWorkerVersion.parse(version)];
}
