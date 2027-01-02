import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import release from "../../../provisioner-releases/2027.01.02.1.json";
import type { FirstBootOperationScope } from "./first-boot-operations";
import {
  parseProviderGuestClock,
  providerGuestBundleScopeSha256,
  type ProviderGuestClock,
} from "./provider-guest-bundle";
import { providerGuestWorkerRecipe } from "./provider-guest-worker-recipes";

export type ProviderGuestWorkerRecipe = ReturnType<typeof providerGuestWorkerRecipe>;
export type ProviderGuestWorkerRecipeVersion = Parameters<typeof providerGuestWorkerRecipe>[0];

export const CURRENT_PROVISIONER_VERSION = "2027.01.02.1" as const;
export const CURRENT_PROVISIONER_RELEASE = release;

export const sha256Hex = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export const WorkerUuidSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const WorkerDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const WorkerCleanupSchema = z.union([
  z.object({ state: z.literal("pending") }).strict(),
  z.object({ state: z.enum(["not_started", "verified_stopped"]), bootId: WorkerUuidSchema }).strict(),
]);

const EXECUTABLE_BUNDLE_FILES = new Set([
  "hivra-browser-apply",
  "hivra-guest-ssh-known-hosts",
  "hivra-network-preflight",
  "hivra-tg-apply",
]);

const CURRENT_BUNDLE_ROWS = release.files
  .map(file => [
    file.path,
    file.sha256,
    file.bytes,
    file.path.endsWith(".sh") || EXECUTABLE_BUNDLE_FILES.has(file.path) ? 0o700 : 0o600,
  ] as const)
  .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

export const CURRENT_BUNDLE_SHA256 = sha256Hex(JSON.stringify(CURRENT_BUNDLE_ROWS));

// Python worker.encode adds a newline; the bundle manifest digest does not.
export function computeWorkerClosureSha256(closurePaths: readonly string[]): string {
  return sha256Hex(JSON.stringify(CURRENT_BUNDLE_ROWS.filter(row => closurePaths.includes(row[0]))) + "\n");
}

export const HISTORICAL_DESKTOP_WORKER_BUNDLES = [
  ["2026.12.01.1", "534f64565b3acc920aad32ff3f724a55bfbfddf47ba30127ce969a10699682e9"],
  ["2026.12.01.2", "ad50296fea750aedbaf24cc9341448b0667f244d4769cb1d741bc34639d46344"],
  ["2026.12.02.1", "b3240b7026ac266075099b3edffccc75a31b0faeeeaf52dab70134c3aee162ab"],
  ["2026.12.02.2", "146fe7dd040af446ac0ae2914f9a7227b45787ddff9ae7350278759448e6e008"],
  ["2026.12.02.3", "9724645de59b3d170349baf2b54c850de126e043991a20e0e54835cb2d930676"],
  ["2026.12.02.4", "be0c38d97ca2114dbaf9b43ad13c5f6a94511c06787aea59b261127934e9e2e6"],
  ["2026.12.03.1", "d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe"],
  ["2026.12.03.2", "3eba4b85b5de642fa65cc0b3a355fdb01aaa42752e6795f25107215020ad57c9"],
  ["2026.12.07.1", "4b7d6ba75182cf571fe62c4296bba582d57d6de9c29f6f96883da7a69a2bb038"],
  ["2026.12.12.1", "3238295a60fe8aba1f3f84109e7ed36a8ab1ff9761c97dfdc8ba0ef15bc2ca46"],
  ["2026.12.13.1", "459273afe0874c76ca4c6030e167b5aaf66a6df1d59c5b132abe323fef794ea6"],
  ["2026.12.16.1", "7ac25bf7fad3b1177d47c525afa8ee05485c9dce4461d4326ad771d7fe498de9"],
  ["2026.12.16.2", "5567a074fb987b682f15eee7ce89f195e5f281193734fcf12d03da66f8009e07"],
  ["2026.12.17.1", "9782ee87482c44ca75f9e94f20a7a21e3634ca3b2d4c257bcd7305cd32332557"],
  ["2026.12.17.2", "f30225bf76749447c3070669f31480875c30b4a29944690db440d4fbaa5abf95"],
  ["2026.12.29.1", "3e6a7db3488134c770aaa0e0d080f22bb683fb603b898c76e56345ae98c46786"],
  ["2026.12.29.2", "d25e5d793b5d4e58b08eabfbcd550c629ca6a999e9e162e8b65cef43d57972f7"],
  ["2026.09.24.4", "3bc4df89f60582b8f9505e3ab9ee6b5a4a751a2633b2d709a1f4b12549fd3b49"],
  ["2026.10.07.1", "bbebf7e4d12adbb75069b86f6eb9681d173066437d2b29ce49cff1250159a3d3"],
  ["2026.10.20.1", "a2fc56f1a4cf4a1d66f17654c441b70c27cc18960c3e48c570b7032976cdde2e"],
  ["2026.11.03.1", "7d2d002b3e312c953930a6c18a5dc4c03632d6b55d4877d944d8c52084050b86"],
  ["2026.11.10.1", "e57d625db5e9f9b79d99f8a245a7f743ece2f7f1359d1a0a667a0d2918044c84"],
  ["2026.11.10.2", "0236e50ffda2ef8f88c1334a6088f8e673c751263dc6184ab70ba37c9365b827"],
  ["2026.11.10.3", "37a30a87d5ed9ff618242d741daecd389ca32ab34716eeb7936849f686e9f87e"],
  ["2026.11.10.4", "83662174a473651d09b535b4deeca3e8342d6294eaa7efa17d18b3592ccc283e"],
  ["2026.11.11.1", "977de3d5d95252312cd75847d9b7762aa25b738153c12b09f5797fc8a35c9bb7"],
  ["2026.11.11.3", "b0a1ff631ab30fdda0c4ec5016a8c7d22888064134a82ae88594679c107b78e8"],
  ["2026.11.11.4", "f5e0c408e47f9c1950da3e228bf4234be877ab613de966bfea7540da35daee45"],
  ["2026.11.11.5", "e4c439b7e1590de448c204232543a1a9e2b0ca695efd652d79f934e38e97c5cf"],
  ["2026.11.11.6", "f2148144fee2ab681d36c584d882198c8bded295c3f6375780919e113ad0ef86"],
  ["2026.11.11.7", "880754711e2f8bd3d57eaa11b8dc1be47780de107214f610d2fbbe261d32eb0e"],
  ["2026.11.12.1", "d79a91eccf3d7aacc65efe2fdbe55e00f564caabc24f0ff4c0a5a324985d8e1c"],
  ["2026.11.12.2", "b42e5c39bbc4f7ce155816e8db4944a951a8040b1c4b80238df00ff575cd6737"],
  ["2026.11.12.3", "12ea5f0465a901a5b27a6b780fa3f497bf26006346209f7a7028d2b413d1e1a9"],
  ["2026.11.12.4", "65e603d9fa6930b1625be3bc89396286fa511f00df539eb99bc1a51554ffbba9"],
  ["2026.11.12.5", "2732136b7f6a94d42356c295f5414c90127e35d0608ee8bc2f74c2e3f4188f71"],
  ["2026.11.13.1", "19696e4692b2139538a76b2f2fbc5b78b15e83a8fa11cb271299183f9e9ca25d"],
  ["2026.11.13.2", "c89d66209b3f2019a1f0fab017b8e8631c2e6426ec1bd66c22ada361ea8bc72b"],
  ["2026.11.13.3", "f0e86fbe69ab3a44378010da7058df2bcdfe4375ad49cd7921325c2602c7b6c3"],
  ["2026.11.13.4", "b5266ae6dc98bef2f4134be25ac540703d3a8e641e8129ddd02caaaa747e3716"],
  ["2026.11.13.5", "c7c400fdd3009867c86ed21610c765f077b03e038f1ddcbec75966304ac5bd9f"],
  ["2026.11.13.6", "e402a4a3b2359852034c43354eac986014db92f354f204ea13728edcbf073f25"],
  ["2026.11.14.1", "03f424cd434b5142c8f482c67ad5b2a61787a5404a2cb8ec6a2ecd4fec72fd04"],
  ["2026.11.15.1", "4729a8faca0ab45d854ad48423ee6d87bfb94e818ce27599817998fdf2ababd8"],
  ["2026.11.15.2", "49a8f66e3fca1577e7932a2338de16e9c04d77bc9eb130ae81ccb7ac3a692cef"],
  ["2026.11.15.3", "a96d8c478acb7d8a2d97cc86e23515a7968cdf0e298307ca200b6d8512a0f5d8"],
  ["2026.11.15.5", "763ce9f86132cd5051819f3a4fe35cfd296ec2551f68000818a85ad980f22c58"],
  ["2026.11.15.6", "3063e0f8e3f0fbd3d256d9b6ae635bf02d129c049c99849ae376e03082896973"],
  ["2026.11.15.7", "28ae48475970fd17617292ae3a3b9823769ed3c9c8fc9d9a6774d32199a510ff"],
  ["2026.11.15.8", "697c6313094ef71186f966402e32524d8ae9f49c0f1b86d4d9d918dac8e0d499"],
  ["2026.11.17.1", "992ed8cd0bbfda5a5d2774394000339c0a7245f1ce15775c74f6d9424238493e"],
  ["2026.11.17.2", "9010b4c2b0abf9863fc70b3e8482fc500ecb4cfa8ced51f3776006e2066ebb02"],
  ["2026.11.17.3", "1346e7abf511d196a889b87231c098b7c6c9694690177db57a28ae2e8c368485"],
  ["2026.11.17.4", "001acfd88189bb756f0fee77209ade989f990d1eaae7b5bc992604cea514cbdf"],
  ["2026.11.17.5", "8c726d7c0c3959256bc42c935cedf9f6223e56941afb5caca16e1a8a2a13259c"],
  ["2026.11.17.6", "32f390c60478608464840c4471a10de28ddb8538cad795c63604df97b47c00f7"],
  ["2026.11.17.7", "2a7bcbfa2c1f5ee25763ee24c9da67d2adb9b7d7d8f6e8ed67fb4af631a1bda8"],
  ["2026.11.17.8", "35e68e27defa35a87bc1534c2ac8892bf1bbcdb4247486bc6bd098ee71261790"],
  ["2026.11.17.9", "1b4ba16a649580df24e25cd4c8c24e999756286a29bd117e24c0addc4f099d8f"],
  ["2026.11.18.1", "18a96a99165a0266ac83b5807ce14b83aa04b4b6701b19de8314559196dca132"],
  ["2026.11.18.2", "fa76708ee68f6e0626eb98dd1909fae215d4fb2e76373df0427287e35cbeabc8"],
  ["2026.11.18.3", "87177637f262036044be9d3c72fbbe339b80d19061a45d06d766b2531a701a75"],
  ["2026.11.18.5", "7728d82d75d26e95ab4b9ed61ae5f267bed89825618d252b6699701f0819de6c"],
  ["2026.11.19.1", "c8e4bbf72a7e39b1d8c5ddd4f42ee9390fded2925e6c7c1ebb9f61ecde00ba03"],
  ["2026.11.20.1", "4f88c13c76732bc5779afda1d8199e012200fcd653567f7f700f8c3611e8e21a"],
  ["2026.11.20.2", "8ca2ea94e1f70fa13a10da570b087528818386e23486a9b2692780f899f3d007"],
  ["2026.11.20.3", "83c49cb13db2d3356cb37d802349ed745df64a01a86795945ace8dbc50d61f3c"],
  ["2026.11.20.4", "06d38a6e4baedfe8ae7ce029f39c6cdaf30fa842c186d6f430d06db5a08f3d4a"],
  ["2026.11.20.5", "4a567238a31067773d0e74d3184c97b983044c330a4b075f7c484bfd06b7100f"],
  ["2026.11.22.1", "d7f6f75bc3c79435c4b4c72158cd57b9cafcd1e5809f0f1d858f01d12d262f4d"],
  ["2026.11.22.2", "75e7434c68839e0bc362d8cf5f52408dfc0c31301c5f8389e96656bac1cda39d"],
  ["2026.11.22.3", "9263f24c362351b874a52bb727700e6361495da4b75ad7a467aecd6c1c96f2d7"],
  ["2026.11.23.1", "f61c0c827e6c4b628c10b13fa904935a8e419fe1e5909aa1326bcb0fd7611821"],
  ["2026.11.27.4", "56def4d17b574b992598d498b46a586e2c23dd5594281f23c7bb661ec3fa21a0"],
  ["2026.11.27.5", "40de40a1e33ba311586714bb715937eb6a2f6c6c2388ccdf5e4e31d359d2263c"],
  ["2026.11.30.1", "050f78ad14e0cc968df7f1d2b57dc0e8a593e3e8659c014436e7622f55a63ac0"],
  ["2026.11.29.3", "63cfa6ad17a8986571c256585bd78f0ea3419247178e4f14938b94bf0b227bc6"],
  ["2026.11.29.2", "03e5dafec33febccf7578fab0026918f8ddd6e72d901cb31711a141df3da2f5b"],
  ["2026.11.29.1", "e04615247144a53c11d22c2eca484ed69fbe5b8c636d59f527c8c8660d205879"],
  ["2026.11.28.3", "fb582b188711110cf9f4c966574550297dc59fccc191619bebe2dde2f305eba2"],
  ["2026.11.28.2", "dd1edf73e6bb8d5344ac8ef8e385e8cdbdb0efccdd32760ae99a9cdf502e0b27"],
  ["2026.11.28.1", "0b8a869f7690b010cf92033f8947ee625f311883677f9e8a63690e4733511b50"],
  ["2026.11.27.7", "0a3685f32aee9af2852c79b13f00eb5f5e7e983dbd105d94b038e905e3f8173d"],
  ["2026.11.27.6", "986a7c12edf98a7b4d01e73007c3753345bcd33480bd7674ec8449bfbb17486a"],
  ["2026.11.27.3", "db5527a2e26b32897a5c7719acb3f428eb2619ea472820a7c9169f064c49c87d"],
  ["2026.11.27.2", "3f361fe908aa51fa02a6e9de07ffdc881acc25bd60a9f001559915d4f4b48ee3"],
  ["2026.11.27.1", "db5ca976e20d73ba2f310023a68d1e56d6abf8a249feff36900ebc7b574ea591"],
  ["2026.11.26.1", "85070186634722fcf9e346a1ae6630cc30b6fb8809fe3458a47f51055c282a17"],
  ["2026.11.25.2", "666c410c373d21a1f36cf96c2776cb8e31495703cb96f8e1bd5446bc4d566587"],
  ["2026.11.25.1", "e31772cddbca5f2c0480ced6247792366e0ec4ba438dd2735979dabf75fc379a"],
  ["2026.11.21.1", "0ca520a62c0f85664cbb1577c3125eef6371f03e9715eab714fc4118f6c018bf"],
  ["2026.11.18.4", "4eff220ba9a6b103e0a7892204aeccced297674749d0a269916f71736810b6d3"],
  ["2026.11.11.2", "21d6f9aaed7820ef3c80c5fecc2c237ebe9fdc63bcd7b819dae0b341de81a15f"],
  ["2026.11.10.5", "152d4137a9f509b4461dd444c43dff214dab3cdf6fc2c6affcf699c77588f993"],
  ["2026.10.20.2", "e89fbe1b10c5ed4c365a0d300b79c4b8f836a6c4811e7eb8b579defb0cd67f42"],
  ["2026.09.24.3", "bd19950142f7c8e76f615b2ed1de075f76372a3b49bedd5291fa2242c540ce73"],
  ["2026.09.24.2", "54898f145b981d4933bb32f09cdfa06e2e75a5c4916fe9a204f86fce6d8d5624"],
  ["2026.09.24.1", "23214684196ddc161e76df3b49501c2239c4843e751497b332d81088802e5e04"],
  ["2026.09.22.2", "1569888d0f18186e8291c9752a3b2823028afb044c8596e129924ce05dfc147a"],
  ["2026.09.22.1", "bff286ca0eb95e56f27ff1c8f5ee26e0f759032f892d46a1106c57296e4e4850"],
  ["2026.09.21.1", "ff60ff578397dbb49f3405762b4733adc0187b9912e8340671678351295a1469"],
  ["2026.09.15.2", "17f367fbffbda1212fd61e4aab5e45f0646528de388b0667d0e4dc33c011711f"],
  ["2026.09.15.1", "8c78992766b7f6f5aa499556342e3ff4e340bd5f8718850b488b4ce09e8dcf49"],
  ["2026.09.08.3", "9f7d173d1912dc3001770ecbb5fc31b601660b331591b0526311f666057318f9"],
  ["2026.09.08.2", "1660674e4927585463122666f3471de1ce7e6bc391f476c83f2fb96548f9672e"],
  ["2026.09.07.1", "73ba80eb4007cdba90046637af0efc4712b395532a3fe890cc6a2bbb6dc322cb"],
  ["2026.09.06.4", "a832ddf64c1d7f35bf80f2886d00579580befd03d8c025e9f638cc5fff1761db"],
  ["2026.09.06.3", "5ea99797e6a1f7b105d1af07c191585c386df5590bd65a3389f045a41466dbef"],
  ["2026.09.06.2", "9ace71d709cb9aabd27f188c3a6f6ca98fe906d619f156a1b47928fa22c54aee"],
  ["2026.09.06.1", "61ab17bececd79e77464acc2653bb549d811628544a36942302b597473d2900c"],
  ["2026.09.05.10", "c48b6f0df47743e4fd4978b3a886e1fb68ee5cc163d51781cd8c7a4a539b7860"],
  ["2026.09.05.9", "89b5e64591d3cff0f2a4f28460ee9075221946ed37694ec5eb566c5a40af4127"],
  ["2026.09.05.8", "007b9fcf9b667da3264875682d0d72feabff5729b4d7adcc168f6a2dbbcdc545"],
  ["2026.09.05.7", "d3631ea66b7d74084e1f29e7795f2459e6e215c4f97a6e231ccf480f3cb9ba9b"],
  ["2026.09.05.6", "1226dfc97e54f745b84b934e89246adc4453f85b3bdad1e14fc892d9ff5d1da4"],
] as const;

export const HISTORICAL_PRE_DESKTOP_NATIVE_BUNDLES = [
  ["2026.08.31.3", "8f74ff4ce921d21c84784fdff6885f2ff60b1e83b9c1f3609a95422982bc16ec"],
  ["2026.08.31.4", "bb67d66049af310db6f91b9627bd6e0bc25543e9629c9fc264d816b7ffb7b3aa"],
  ["2026.09.01.1", "efa15f664808c3afa5b1a36a0763d39338d20cbe03acc5c15dc8f82f8e2957b9"],
  ["2026.09.01.2", "a0a1504fa588332adf3b5a43a88164d61f138f0de61a0d10426f5321cd81b06f"],
  ["2026.09.01.3", "1d42b30677175bdd07939a98d219321f503b8180934df70e8d633c9243c38f67"],
  ["2026.09.01.4", "d5b7864c3d1e02bea13ea2d129de289b82cde59389d284eaba56b64e34e1f620"],
  ["2026.09.01.5", "986bcf1fcd3f6b0f1d7d3e6fdeec795431ec959b7540e02ce6c6b7f3a7c47cc5"],
  ["2026.09.01.6", "96fd54d3001f8dffbe2419c55ad5669a18b0f3d6ff90bc5dab74e699e9cf8cd1"],
  ["2026.09.01.7", "88c0c157e03a0e6f70ccd7a3d3b7e6e4ea890638210cdde53a7b39f878994314"],
  ["2026.09.01.8", "d641a55cb724a59abf5f5453b44bd00a4078be923956b5b82f11a0fd2fbcb4e0"],
  ["2026.09.01.9", "d2666888d06a02ec75a8edb771e32487e57f54588d527e004bfe134dedb5d246"],
  ["2026.09.02.1", "7122d4a6b6c0ce4e498841800ad0b372a76e57ca6d67f24245f070df7a61787c"],
  ["2026.09.02.2", "8897b6ffe01a8182536546834f2025e738435893969ea98aa9b2aff3b2f49730"],
  ["2026.09.02.3", "78fcc31893fe1837dff872d3feb05f374532e35c568a6d99477d19f276c39374"],
  ["2026.09.02.4", "72df19a49b746d09b73d8569512707d406c08ccf847a6896991a256a741642e3"],
  ["2026.09.02.5", "7e91cd275b0af9c7cefe7be8345a288d503873e06858460cb7ef0be14c009944"],
  ["2026.09.02.6", "98a08c2806a359533a7fdd9768b238bdb4c6647aaa46f48fd939aef00a02f2d2"],
  ["2026.09.02.7", "4651a9d5d96cbc43b32462c1ff4c149db22a547e5c571f25feeb1f2c761b35c0"],
  ["2026.09.02.8", "1b76e0a91dc9191319c8bfd519114d12934e75b89378a84113cb12d49667b999"],
  ["2026.09.03.1", "465b0c04f930f1a33a231cb1473df3333c3344c849c561aebbef2c5ff502b499"],
  ["2026.09.03.2", "381ba2ebcd9e47aa9f16df134a090f5268caee93972c1704c7be5e9086d22215"],
  ["2026.09.04.1", "947ade5139187a4dc4116378b16387c5cda847639900cd397388ea62a0930778"],
  ["2026.09.04.2", "b758765fd8de28fe3fc2c0b6aa4029579c4616ab110686778e4a814bc646ce87"],
  ["2026.09.04.3", "5d91ff037a175eefedc0ed6def31ebe51f43cc212789e6720576356edd6527b4"],
  ["2026.09.04.4", "b9ae70bf6469b3c0c726616f7103d7ab809730ab84726a0b7a4a37b2680622a6"],
  ["2026.09.05.1", "38d91e8f2077f0044beaec57d1846943379a1291225cc2992e71064f63364c93"],
  ["2026.09.05.2", "391a7ea9b299c01b65b2765824760af3d6a813aa2ae44f129dd9ffb660041b41"],
  ["2026.09.05.3", "523d59b6e8f89a490558bedd229125e949119b4969b5233e0e12408156fdd269"],
  ["2026.09.05.4", "cbae304443716f6677a68d398628f2f7296be5f155af8b64b1cb99b84bde250d"],
  ["2026.09.05.5", "64f86f200ee20aa06e4ff2a56369daddd7b85a723a1688a5e113b8f16f98e596"],
] as const;

export type ProviderDesktopProvisionerVersion =
  | "2026.09.08.1"
  | (typeof HISTORICAL_DESKTOP_WORKER_BUNDLES)[number][0]
  | typeof CURRENT_PROVISIONER_VERSION;

export type ProviderNativeProvisionerVersion =
  | (typeof HISTORICAL_PRE_DESKTOP_NATIVE_BUNDLES)[number][0]
  | ProviderDesktopProvisionerVersion;

export const WorkerStateSchema = z.enum(["unknown", "running", "stopping", "cancelled", "failed", "succeeded"]);
export type WorkerState = z.infer<typeof WorkerStateSchema>;
export type WorkerCleanup = z.infer<typeof WorkerCleanupSchema>;

export function buildWorkerBundleSchema<TVersion extends string>(provisionerVersion: TVersion, bundleSha256: string) {
  return z.object({
    version: z.literal(1),
    state: z.literal("bundle_installed"),
    scopeSha256: WorkerDigestSchema,
    bundleSha256: z.literal(bundleSha256),
    provisionerVersion: z.literal(provisionerVersion),
  }).strict();
}

export function buildWorkerCleanupProfileSchema<TProfile extends string>(profile: TProfile, closureSha256: string) {
  return z.object({
    profile: z.literal(profile),
    closureSha256: z.literal(closureSha256),
  }).strict();
}

export function isValidWorkerReceiptState(state: WorkerState, stopped: boolean, cleanup: WorkerCleanup): boolean {
  return stopped === ["cancelled", "failed", "succeeded"].includes(state)
    && (cleanup.state === "pending" || stopped)
    && (cleanup.state !== "not_started" || state === "cancelled");
}

// Retained recovery takes precedence and never even reads the current bundle.
// Only the pre-dispatch absence case may use the SAME pinned worker from
// current. A missing/changed retained controller after dispatch cannot be
// repaired or hidden by a fallback, download, overwrite or new release.
export function buildRetainedWorkerScript(params: {
  action: "start" | "status" | "cancel";
  rawRequest: string;
  recipe: ProviderGuestWorkerRecipe;
  unverifiedErrorMessage: string;
}): string {
  const { action, rawRequest, recipe, unverifiedErrorMessage } = params;
  return `import base64, hashlib, io, os, stat, sys
try:
    def directory(path):
        info = os.lstat(path)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError()
    def exists(path):
        try:
            os.lstat(path)
            return True
        except FileNotFoundError:
            return False
    path = "/opt/hivra/provider-bundle/current/hivra-provider-worker.py"
    retained = False
    ${action === "start" ? "# Starts use the exact current bundle; the worker retains it before dispatch." : `for parent in ["/", "/var", "/var/lib"]:
        directory(parent)
    root = "/var/lib/hivra/provider-install"
    if exists("/var/lib/hivra"):
        directory("/var/lib/hivra")
        if exists(root):
            directory(root)
            if exists(root + "/controller.py"):
                path = root + "/controller.py"
                retained = True
            elif exists(root + "/dispatch.json") or exists(root + "/started.json"):
                raise ValueError()`}
    if not retained:
        for parent in ["/", "/opt", "/opt/hivra", "/opt/hivra/provider-bundle", "/opt/hivra/provider-bundle/current"]:
            directory(parent)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size != ${recipe.workerSize}:
            raise ValueError()
        with os.fdopen(fd, "rb", closefd=False) as stream:
            source = stream.read(${recipe.workerSize + 1})
    finally:
        os.close(fd)
    if hashlib.sha256(source).hexdigest() != "${recipe.workerSha256}":
        raise ValueError()
    module = {"__name__": "hivra_provider_worker", "__file__": path}
    exec(compile(source, path, "exec"), module)
    sys.argv = [path]
    sys.stdin = io.TextIOWrapper(io.BytesIO(base64.b64decode("${Buffer.from(rawRequest).toString("base64")}", validate=True)), encoding="utf-8")
    sys.exit(module["main"]())
except Exception:
    print("${unverifiedErrorMessage}", file=sys.stderr)
    sys.exit(1)
`;
}

export function buildProviderWorkerPlanCore<TIdentity extends {
  agentId: string;
  operationId: string;
  bundle: { scopeSha256: string; provisionerVersion: ProviderGuestWorkerRecipeVersion };
}>(params: {
  action: "start" | "status" | "cancel";
  agentId: string;
  operationId: string;
  scope: FirstBootOperationScope;
  clock: ProviderGuestClock;
  maxRunMs: number;
  identity: TIdentity;
  manifest?: unknown;
  launch?: unknown;
  unverifiedErrorMessage: string;
  verifyRecipe?: (provisionerVersion: string, recipe: ProviderGuestWorkerRecipe) => void;
}): { identity: TIdentity; script: string } {
  const checkedClock = parseProviderGuestClock(`HIVRA_GUEST_CLOCK_V1 ${JSON.stringify(params.clock)}\n`);
  if (checkedClock.boottimeMs > Number.MAX_SAFE_INTEGER - params.maxRunMs) throw new Error();
  if (
    params.identity.agentId !== params.agentId
    || params.identity.operationId !== params.operationId
    || params.identity.bundle.scopeSha256 !== providerGuestBundleScopeSha256(params.scope)
  ) {
    throw new Error();
  }
  const request = params.action === "start"
    ? { action: params.action, identity: params.identity, clock: checkedClock, manifest: params.manifest, launch: params.launch }
    : { action: params.action, identity: params.identity, clock: checkedClock };
  const rawRequest = JSON.stringify(request);
  if (Buffer.byteLength(rawRequest) > 128 * 1024) throw new Error();
  const recipe = providerGuestWorkerRecipe(params.identity.bundle.provisionerVersion);
  params.verifyRecipe?.(params.identity.bundle.provisionerVersion, recipe);
  const script = buildRetainedWorkerScript({
    action: params.action,
    rawRequest,
    recipe,
    unverifiedErrorMessage: params.unverifiedErrorMessage,
  });
  return { identity: params.identity, script };
}

export function parseProviderWorkerReceiptCore<TIdentity, TReceipt>(params: {
  output: string;
  expected: TIdentity;
  clock: ProviderGuestClock;
  identitySchema: z.ZodType<TIdentity>;
  receiptSchema: z.ZodType<TReceipt>;
  cleanupKey: "nativeCleanup" | "desktopCleanup";
  errorMessage: string;
}): TReceipt {
  try {
    const marker = "HIVRA_PROVIDER_WORKER_V1 ";
    const checkedClock = parseProviderGuestClock(`HIVRA_GUEST_CLOCK_V1 ${JSON.stringify(params.clock)}\n`);
    if (
      Buffer.byteLength(params.output) > 4096
      || !params.output.startsWith(marker)
      || !params.output.endsWith("\n")
      || params.output.indexOf("\n") !== params.output.length - 1
      || params.output.includes("\r")
    ) {
      throw new Error();
    }
    const receipt = params.receiptSchema.parse(JSON.parse(params.output.slice(marker.length)));
    const record = receipt as Record<string, unknown>;
    const cleanup = record[params.cleanupKey] as z.infer<typeof WorkerCleanupSchema>;
    if (
      JSON.stringify(record.identity) !== JSON.stringify(params.identitySchema.parse(params.expected))
      || (cleanup.state !== "pending" && cleanup.bootId !== checkedClock.bootId)
    ) {
      throw new Error();
    }
    return receipt;
  } catch {
    throw new Error(params.errorMessage);
  }
}
