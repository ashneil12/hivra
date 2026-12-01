#!/usr/bin/env node
// Discover OSI-licensed, actively maintained self-hosted open-source GitHub
// repositories suitable for the Hivra universal catalog.
//
// Usage:
//   node scripts/catalog-curator/discover-candidates.mjs --out /tmp/queue.jsonl [--limit 1200]

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DASHBOARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LEDGER_PATH = path.join(DASHBOARD_DIR, "catalog-curation", "candidates.jsonl");

export const OSI_LICENSES = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-3-Clause",
  "ISC",
  "MIT OR Apache-2.0",
  "GPL-2.0",
  "GPL-3.0",
  "AGPL-3.0",
  "LGPL-2.1",
  "LGPL-3.0",
  "MPL-2.0",
]);

const PRIORITY_REPOS = [
  "langflow-ai/langflow",
  "cheaper-inference/OmniRoute",
  "FlowiseAI/Flowise",
  "danny-avila/LibreChat",
  "paperless-ngx/paperless-ngx",
  "TryGhost/Ghost",
  "nocodb/nocodb",
  "pocketbase/pocketbase",
  "BookStackApp/BookStack",
  "plankanban/planka",
  "penpot/penpot",
  "knadh/listmonk",
  "louislam/dockge",
  "amir20/dozzle",
  "Stirling-Tools/Stirling-PDF",
  "go-vikunja/vikunja",
  "usememos/memos",
  "karakeep-app/karakeep",
  "mealie-recipes/mealie",
  "actualbudget/actual",
  "rustdesk/rustdesk-server",
  "jaegertracing/jaeger",
  "prometheus/prometheus",
  "go-gitea/gitea",
  "woodpecker-ci/woodpecker",
  "hoppscotch/hoppscotch",
  "mattermost/mattermost",
  "zulip/zulip",
  "discourse/discourse",
  "flarum/flarum",
  "goauthentik/authentik",
  "keycloak/keycloak",
  "pocket-id/pocket-id",
  "budibase/budibase",
  "ToolJet/ToolJet",
  "medusajs/medusa",
  "strapi/strapi",
  "directus/directus",
  "PayloadCMS/payload",
  "typebot-io/typebot.io",
  "formbricks/formbricks",
  "twentyhq/twenty",
  "makeplane/plane",
  "huly-io/huly-selfhost",
  "SiYuan-Note/siyuan",
  "AppFlowy-IO/AppFlowy-Cloud",
  "outline/outline",
  "logseq/logseq",
  "joplin/joplin",
  "glanceapp/glance",
  "ajnart/homarr",
  "homarr-labs/homarr",
  "benphelps/homepage",
  "gethomepage/homepage",
  "bastienwirtz/homer",
  "shlinkio/shlink",
  "thedevs-network/kutt",
  "YOURLS/YOURLS",
  "PrivateBin/PrivateBin",
  "svenstaro/miniserve",
  "filebrowser/filebrowser",
  "gtsteffaniak/filebrowser",
  "timvisee/send",
  "stonith404/pingvin-share",
  "cypht-org/cypht",
  "roundcube/roundcubemail",
  "stalwartlabs/mail-server",
  "navidrome/navidrome",
  "jellyfin/jellyfin",
  "photoprism/photoprism",
  "lycheeorg/lychee",
  "tandoorrecipes/recipes",
  "grocy/grocy",
  "firefly-iii/firefly-iii",
  "maybe-finance/maybe",
  "dgtlmoon/changedetection.io",
  "n0rthernl1ghts/watcharr",
  "seerr-team/seerr",
  "fallenbagel/jellyseerr",
  "Radarr/Radarr",
  "Sonarr/Sonarr",
  "Prowlarr/Prowlarr",
  "Lidarr/Lidarr",
  "Readarr/Readarr",
  "morpheus65535/bazarr",
  "Tautulli/Tautulli",
  "rommapp/romm",
  "bunkerity/bunkerweb",
  "NginxProxyManager/nginx-proxy-manager",
  "traefik/traefik",
  "caddyserver/caddy",
  "TechnitiumSoftware/DnsServer",
  "pi-hole/pi-hole",
  "0xERR0R/blocky",
  "wg-easy/wg-easy",
  "juanfont/headscale",
  "netbirdio/netbird",
  "louislam/uptime-kuma",
  "TwiN/gatus",
  "statping-ng/statping-ng",
  "oneuptime/oneuptime",
  "checkmate/checkmate",
  "bluewave-labs/Checkmate",
  "nicolargo/glances",
  "getsentry/sentry",
  "glitchtip/glitchtip",
  "SigNoz/signoz",
  "uptrace/uptrace",
  "VictoriaMetrics/VictoriaMetrics",
  "meilisearch/meilisearch",
  "typesense/typesense",
  "searxng/searxng",
  "whoogle-search/whoogle-search",
  "benbusby/whoogle-search",
  "weaviate/weaviate",
  "milvus-io/milvus",
  "langfuse/langfuse",
  "BerriAI/litellm",
  "Portkey-AI/gateway",
  "one-api/one-api",
  "songquanpeng/one-api",
  "lobehub/lobe-chat",
  "ChatGPTNextWeb/NextChat",
  "mckaywrigley/chatbot-ui",
  "khoj-ai/khoj",
  "onyx-dot-app/onyx",
  "infiniflow/ragflow",
  "quivr-ai/quivr",
  "kotaemon/kotaemon",
  "Cinnamon/kotaemon",
  "mintplex-labs/anything-llm",
  "windmill-labs/windmill",
  "kestra-io/kestra",
  "PrefectHQ/prefect",
  "dagster-io/dagster",
  "temporalio/temporal",
  "triggerdotdev/trigger.dev",
  "activepieces/activepieces",
  "huginn/huginn",
  "automatisch/automatisch",
  "plausible/analytics",
  "matomo-org/matomo",
  "posthog/posthog",
  "aptabase/aptabase",
  "swetrix/swetrix",
  "rybbit-io/rybbit",
  "metabase/metabase",
  "apache/superset",
  "getredash/redash",
  "lightdash/lightdash",
  "evidence-dev/evidence",
  "pgadmin-org/pgadmin4",
  "sosedoff/pgweb",
  "adminer-org/adminer",
  "vrana/adminer",
  "phpmyadmin/phpmyadmin",
  "cloudreve/Cloudreve",
  "alist-org/alist",
  "owncloud/ocis",
  "seafile/seafile",
  "pydio/cells",
  "nextcloud/server",
  "minio/minio",
  "rustfs/rustfs",
  "garagehq/garage",
  "coder/code-server",
  "linuxserver/docker-code-server",
  "gitpod-io/openvscode-server",
  "sxyazi/yazi",
  "tsl0922/ttyd",
  "butlerx/wetty",
  "sorenisanerd/gotty",
  "jesseduffield/lazygit",
  "act-org/act",
  "drone/drone",
  "concourse/concourse",
  "argoproj/argo-cd",
  "argoproj/argo-workflows",
  "fluxcd/flux2",
  "goharbor/harbor",
  "distribution/distribution",
  "verdaccio/verdaccio",
  "devpi/devpi",
  "athens-artifacts/athens",
  "renovatebot/renovate",
  "dependabot/dependabot-core",
  "sonarqube/sonarqube",
  "DefectDojo/django-DefectDojo",
  "DependencyTrack/dependency-track",
  "aquasecurity/trivy",
  "wazuh/wazuh",
  "crowdsecurity/crowdsec",
  "openbao/openbao",
  "infisical/infisical",
  "passbolt/passbolt_api",
  "bitwarden/self-host",
  "dani-garcia/vaultwarden",
  "keeweb/keeweb",
  "keycloak/keycloak",
  "casdoor/casdoor",
  "logto-io/logto",
  "zitadel/zitadel",
  "ory/kratos",
  "authelia/authelia",
  "lldap/lldap",
  "kanidm/kanidm",
  "matrix-org/synapse",
  "element-hq/element-web",
  "cinnyapp/cinny",
  "RocketChat/Rocket.Chat",
  "mattermost/mattermost-server",
  "revoltchat/self-hosted",
  "StoatChat/stoat",
  "sharkord/sharkord",
  "ntfy/ntfy",
  "binwiederhier/ntfy",
  "gotify/server",
  "apprise/apprise",
  "caronc/apprise-api",
  "getgrav/grav",
  "wordpress/wordpress",
  "wagtail/wagtail",
  "directus/directus",
  "payloadcms/payload",
  "decaporg/decap-cms",
  "tinacms/tinacms",
  "writefreely/writefreely",
  "getzola/zola",
  "gohugoio/hugo",
  "mkdocs/mkdocs",
  "squidfunk/mkdocs-material",
  "requarks/wiki",
  "docmost/docmost",
  "outline/outline",
  "hedgedoc/hedgedoc",
  "silverbulletmd/silverbullet",
  "triliumnext/trilium",
  "flatnotes/flatnotes",
  "dullage/flatnotes",
  "benjaminjonard/joplin-server",
  "standardnotes/server",
  "blinko-space/blinko",
  "usememos/memos",
  "hoarder-app/hoarder",
  "sissbruecker/linkding",
  "linkwarden/linkwarden",
  "wallabag/wallabag",
  "readeck/readeck",
  "karakeep-app/karakeep",
  "ArchiveBox/ArchiveBox",
  "SingleFile/SingleFile",
  "FreshRSS/FreshRSS",
  "miniflux/v2",
  "DIYgod/RSSHub",
  "tt-rss/tt-rss",
  "commafeed/commafeed",
  "Athou/commafeed",
  "yarr/yarr",
  "nkanaev/yarr",
  "glanceapp/glance",
  "immich-app/immich",
  "entephotos/ente",
  "ente-io/ente",
  "photoview/photoview",
  "librephotos/librephotos",
  "piwigo/Piwigo",
  "chevereto/chevereto",
  "advplyr/audiobookshelf",
  "Kareadita/Kavita",
  "gotson/komga",
  "janeczku/calibre-web",
  "crocodilestick/Calibre-Web-Automated",
  "Suwayomi/Suwayomi-Server",
  "stumpapp/stump",
  "funkwhale/funkwhale",
  "koel/koel",
  "airsonic-advanced/airsonic-advanced",
  "deluan/navidrome",
  "owncast/owncast",
  "Chocobozzz/PeerTube",
  "invidious/invidious",
  "TeamPiped/Piped",
  "tubearchivist/tubearchivist",
  "alexta69/metube",
  "imputnet/cobalt",
  "ytdl-org/youtube-dl",
  "pinchflat/pinchflat",
  "kieraneglin/pinchflat",
  "excalidraw/excalidraw",
  "jgraph/drawio",
  "tldraw/tldraw",
  "mermaid-js/mermaid-live-editor",
  "yuzutech/kroki",
  "CorentinTh/it-tools",
  "gchq/CyberChef",
  "C4illin/ConvertX",
  "gotenberg/gotenberg",
  "Stirling-Tools/Stirling-PDF",
  "bento-pdf/bento-pdf",
  "alam00000/bentopdf",
  "paperless-ngx/paperless-ngx",
  "docusealco/docuseal",
  "documenso/documenso",
  "invoiceninja/invoiceninja",
  "crater-invoice/crater",
  "akaunting/akaunting",
  "kimai/kimai",
  "solidtime-io/solidtime",
  "traggo/server",
  "muety/wakapi",
  "ActivityWatch/activitywatch",
  "monicahq/monica",
  "monicahq/chandler",
  "twentyhq/twenty",
  "espocrm/espocrm",
  "suitecrm/SuiteCRM",
  "frappe/erpnext",
  "odoo/odoo",
  "Dolibarr/dolibarr",
  "grocy/grocy",
  "hay-kot/homebox",
  "sysadminsmedia/homebox",
  "snipe/snipe-it",
  "netbox-community/netbox",
  "racktables/racktables",
  "phpipam/phpipam",
  "dawarich/dawarich",
  "Freika/dawarich",
  "seanmorley15/AdventureLog",
  "johanohly/AirTrail",
  "wger-project/wger",
  "jovandeginste/workout-tracker",
  "samchon/typia",
  "hoppscotch/hoppscotch",
  "usebruno/bruno",
  "Kong/insomnia",
  "swagger-api/swagger-ui",
  "scalar/scalar",
  "stoplightio/prism",
  "wiremock/wiremock",
  "mockoon/mockoon",
  "mailhog/MailHog",
  "axllent/mailpit",
  "inbucket/inbucket",
  "redis/redisinsight",
  "joeferner/redis-commander",
  "mongo-express/mongo-express",
  "mickael-kerjean/filestash",
  "sftpgo/sftpgo",
  "drakkan/sftpgo",
  "sigoden/dufs",
  "schlagmichdoch/PairDrop",
  "snapdrop/snapdrop",
  "localsend/localsend",
  "syncthing/syncthing",
  "rclone/rclone",
  "kopia/kopia",
  "garethgeorge/backrest",
  "duplicati/duplicati",
  "restic/rest-server",
  "borgbackup/borg",
  "wallos/wallos",
  "ellite/Wallos",
  "mayswind/ezbookkeeping",
  "actualbudget/actual",
  "budgetzero/budgetzero",
  "ghostfolio/ghostfolio",
  "rotki/rotki",
  "wealthfolio/wealthfolio",
  "kanboard/kanboard",
  "wekan/wekan",
  "plankanban/planka",
  "focalboard/focalboard",
  "mattermost/focalboard",
  "leantime/leantime",
  "taigaio/taiga-back",
  "opf/openproject",
  "redmine/redmine",
  "fider/fider",
  "getfider/fider",
  "clearflask/clearflask",
  "astuto/astuto",
  "chatwoot/chatwoot",
  "papercups-io/papercups",
  "zammad/zammad",
  "freescout-help-desk/freescout",
  "uvdesk/community-skeleton",
  "osTicket/osTicket",
  "calcom/cal.com",
  "rallly/rallly",
  "lukevella/rallly",
  "framadate/framadate",
  "radicale/radicale",
  "Kozea/Radicale",
  "sabre-io/Baikal",
  "nextcloud/calendar",
  "davis/davis",
  "tchapi/davis",
  "artalkjs/artalk",
  "isso-comments/isso",
  "umputun/remark42",
  "comentario/comentario",
  "apache/answer",
  "thelounge/thelounge",
  "ekzhang/rustpad",
  "ether/etherpad-lite",
  "cryptpad/cryptpad",
  "owncloud/core",
  "gristlabs/grist-core",
  "baserow/baserow",
  "teableio/teable",
  "nocobase/nocobase",
  "appsmithorg/appsmith",
  "saltcorn/saltcorn",
  "pocketbase/pocketbase",
  "appwrite/appwrite",
  "supabase/supabase",
  "nhost/nhost",
  "parse-community/parse-server",
  "hasura/graphql-engine",
  "PostgREST/postgrest",
  "directus/directus",
  "n8n-io/n8n",
  "node-red/node-red",
  "dagu-org/dagu",
  "rundeck/rundeck",
  "semaphoreui/semaphore",
  "ansible-semaphore/semaphore",
  "oliver006/redis_exporter",
  "containrrr/watchtower",
  "nicholas-fedor/watchtower",
  "getwud/wud",
  "portainer/portainer",
  "yacht/yacht",
  "SelfhostedPro/Yacht",
  "moghtech/komodo",
  "henrygd/beszel",
  "netdata/netdata",
  "grafana/grafana",
  "openobserve/openobserve",
  "umami-software/umami",
  "traccar/traccar",
  "AdguardTeam/AdGuardHome",
  "tobychui/zoraxy",
  "librespeed/speedtest",
  "openspeedtest/Speed-Test",
  "Termix-SSH/Termix",
  "Dictionarry-Hub/profilarr",
  "apache/solr",
  "ClickHouse/ClickHouse",
  "jenkinsci/jenkins",
  "gogs/gogs",
  "qdrant/qdrant",
  "chroma-core/chroma",
  "ollama/ollama",
  "QuantumNous/new-api",
];

const SEARCH_QUERIES = [
  "topic:self-hosted docker stars:>300 archived:false",
  "topic:self-hosted docker stars:100..300 archived:false",
  "topic:self-hosted docker-compose stars:>150 archived:false",
  "topic:selfhosted docker stars:>150 archived:false",
  "topic:docker-compose web ui stars:>300 archived:false",
  "topic:ai-agent docker stars:>200 archived:false",
  "topic:llm web ui docker stars:>200 archived:false",
  "topic:mcp-server docker stars:>150 archived:false",
  "topic:workflow-automation docker stars:>150 archived:false",
  "topic:monitoring docker self-hosted stars:>150 archived:false",
  "topic:dashboard self-hosted docker stars:>150 archived:false",
  "topic:wiki self-hosted docker stars:>150 archived:false",
  "topic:notes self-hosted docker stars:>150 archived:false",
  "topic:bookmarks self-hosted docker stars:>100 archived:false",
  "topic:rss-reader self-hosted docker stars:>100 archived:false",
  "topic:kanban self-hosted docker stars:>100 archived:false",
  "topic:project-management self-hosted docker stars:>150 archived:false",
  "topic:file-sharing self-hosted docker stars:>100 archived:false",
  "topic:pastebin self-hosted docker stars:>100 archived:false",
  "topic:url-shortener self-hosted docker stars:>100 archived:false",
  "topic:analytics self-hosted docker stars:>150 archived:false",
  "topic:finance self-hosted docker stars:>100 archived:false",
  "topic:media-server docker stars:>150 archived:false",
  "topic:password-manager self-hosted docker stars:>100 archived:false",
  "topic:cms docker stars:>250 archived:false",
  "topic:crm self-hosted docker stars:>150 archived:false",
  "topic:chat self-hosted docker stars:>150 archived:false",
  "topic:status-page docker stars:>100 archived:false",
  "topic:uptime-monitoring docker stars:>100 archived:false",
  "topic:photo-gallery self-hosted docker stars:>100 archived:false",
  "topic:recipes self-hosted docker stars:>80 archived:false",
  "topic:pdf docker web stars:>100 archived:false",
  "topic:homelab docker stars:>150 archived:false",
  "topic:developer-tools self-hosted docker stars:>150 archived:false",
  "topic:observability docker stars:>200 archived:false",
  "topic:vector-database docker stars:>200 archived:false",
  "topic:search-engine self-hosted docker stars:>150 archived:false",
  "topic:git-server docker stars:>100 archived:false",
  "topic:ci-cd self-hosted docker stars:>150 archived:false",
  "topic:low-code docker stars:>200 archived:false",
  "topic:form-builder self-hosted docker stars:>100 archived:false",
  "topic:helpdesk self-hosted docker stars:>100 archived:false",
  "topic:time-tracking self-hosted docker stars:>100 archived:false",
  "topic:invoicing self-hosted docker stars:>100 archived:false",
  "topic:email self-hosted docker stars:>150 archived:false",
  "topic:calendar self-hosted docker stars:>100 archived:false",
  "topic:whiteboard self-hosted docker stars:>100 archived:false",
  "topic:diagram docker web stars:>100 archived:false",
];

function ghJson(endpoint, timeout = 30_000) {
  const res = spawnSync("gh", ["api", "--hostname", "github.com", endpoint], {
    encoding: "utf8",
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function loadExistingReposAndSlugs() {
  const res = spawnSync(
    process.execPath,
    ["-r", "ts-node/register/transpile-only", "scripts/catalog-curator/dump-manifest.ts", "--all"],
    {
      cwd: DASHBOARD_DIR,
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...process.env,
        TS_NODE_TRANSPILE_ONLY: "true",
        TS_NODE_COMPILER_OPTIONS: JSON.stringify({ module: "commonjs", moduleResolution: "node", resolveJsonModule: true }),
      },
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const existingSlugs = new Set();
  const existingRepos = new Set();
  if (res.status === 0) {
    for (const m of JSON.parse(res.stdout)) {
      existingSlugs.add(m.id.toLowerCase());
      const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/i.exec(m.sourceUrl ?? "");
      if (match) existingRepos.add(match[1].toLowerCase());
    }
  }
  return { existingSlugs, existingRepos };
}

function loadRequeueableLedgerRepos() {
  const repos = [];
  if (!existsSync(LEDGER_PATH)) return repos;
  const lines = readFileSync(LEDGER_PATH, "utf8").split(/\r?\n/).filter((l) => l.trim());
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      if (["compose-needed", "needs-secret", "needs-public-url", "pending"].includes(row.status)) {
        const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)$/i.exec(row.sourceUrl ?? "");
        if (m) repos.push(m[1]);
      }
    } catch {
      /* ignore malformed line */
    }
  }
  return repos;
}

async function main() {
  const argv = process.argv.slice(2);
  const outIdx = argv.indexOf("--out");
  const outPath = outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : "/tmp/hivra-catalog-queue.jsonl";
  const limitIdx = argv.indexOf("--limit");
  const limit = limitIdx >= 0 && argv[limitIdx + 1] ? Number(argv[limitIdx + 1]) : 1500;
  const skipPriority = argv.includes("--no-priority");

  const { existingRepos } = loadExistingReposAndSlugs();
  const seen = new Map();

  const addRepoObj = (repo, priority = 0) => {
    if (!repo || !repo.full_name) return;
    const key = repo.full_name.toLowerCase();
    if (existingRepos.has(key)) return;
    if (repo.archived || repo.disabled || repo.private || repo.fork) return;
    const spdx = repo.license?.spdx_id;
    if (!OSI_LICENSES.has(spdx)) return;
    const prev = seen.get(key);
    const stars = Number(repo.stargazers_count) || 0;
    const score = priority * 1_000_000 + stars;
    if (!prev || score > prev.score) {
      seen.set(key, {
        fullName: repo.full_name,
        name: repo.name,
        owner: repo.owner?.login ?? repo.full_name.split("/")[0],
        description: (repo.description ?? "").trim(),
        license: spdx,
        stars,
        topics: Array.isArray(repo.topics) ? repo.topics.slice(0, 12) : [],
        homepage: repo.homepage ?? "",
        defaultBranch: repo.default_branch ?? "main",
        pushedAt: repo.pushed_at ?? null,
        score,
      });
    }
  };

  if (!skipPriority) {
    const seeded = [...new Set([...loadRequeueableLedgerRepos(), ...PRIORITY_REPOS])];
    process.stderr.write(`[discover] checking ${seeded.length} priority/requeued repos...\n`);
    for (const fullName of seeded) {
      if (existingRepos.has(fullName.toLowerCase())) continue;
      const meta = ghJson(`repos/${fullName}`, 15_000);
      if (meta) addRepoObj(meta, 1);
    }
    process.stderr.write(`[discover] ${seen.size} OSI priority repos queued\n`);
  }

  for (let i = 0; i < SEARCH_QUERIES.length; i += 1) {
    if (seen.size >= limit) break;
    const q = SEARCH_QUERIES[i];
    for (let page = 1; page <= 2; page += 1) {
      const endpoint = `search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=100&page=${page}`;
      const data = ghJson(endpoint, 25_000);
      const items = Array.isArray(data?.items) ? data.items : [];
      for (const item of items) addRepoObj(item, 0);
      if (items.length < 100 || seen.size >= limit) break;
    }
    if ((i + 1) % 8 === 0 || i === SEARCH_QUERIES.length - 1) {
      process.stderr.write(`[discover] query ${i + 1}/${SEARCH_QUERIES.length} -> ${seen.size} unique OSI candidates\n`);
    }
  }

  const ranked = [...seen.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  writeFileSync(outPath, ranked.map((r) => JSON.stringify(r)).join("\n") + (ranked.length ? "\n" : ""));
  process.stdout.write(JSON.stringify({ outPath, count: ranked.length, existingCount: existingRepos.size }, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
