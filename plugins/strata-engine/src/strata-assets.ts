/**
 * The Strata release archives, STATIC (ADR-0045).
 *
 * Every archive this gateway can install — the inference engine, the Python
 * front-end and the shape engines compiled for one model geometry — pinned as
 * `(kind, shape, platform, variant) → version, tag, asset, size, sha256`.
 * Resolution is a memory read, so an install never waits on a vendor feed: the
 * feed was one more release asset behind a `releases/latest/download/` redirect
 * (a second TLS connection to `release-assets.githubusercontent.com`) that failed on
 * flaky links and left shape families uninstallable with no fallback.
 *
 * Why a table instead of the vendor's API at runtime: the vendor does not ship
 * every archive on one tag. The general engine stays on the release that built
 * it (v0.2.25 ships `strata-engine-0.1.73`, v0.2.28 ships none), the front-end
 * moves with the app tags, and each shape engine follows its model. Only a
 * per-asset table can name the tag each archive really lives on, and it also
 * carries the digest the vendor publishes — so an engine download is verified,
 * not trusted.
 *
 * The table is GENERATED — never edited by hand:
 *
 *   bun run models:index            # dry run: report drift
 *   bun run models:index --write    # rewrite the table
 *   bun run models:index --check    # exit 1 on drift
 *
 * The script reads the GitHub releases API (`digest` + `size` per asset) and
 * keeps the NEWEST archive per `(kind, shape, platform, variant)`. A new vendor
 * release that matters is picked up
 * by re-running the script; a model family that needs a NEW shape engine is a
 * catalog row first, because the component name in `strata-index.ts` is what
 * tells the script which archives belong to this gateway.
 */
export type StrataPackageKind = 'engine' | 'control' | 'shape';

export interface StrataPackage {
  kind: StrataPackageKind;
  /** Shape rows only: component without the `strata-` prefix, in ARCHIVE
   *  spelling (`q4-lite`). The catalog's `layout.component` is the dashed
   *  `strata-q4-lite`, so a reader normalizes `_`/`-` before comparing. */
  shape?: string;
  /** Archive version parsed out of its own name (`0.1.73`, `0.1.75.2`) — it
   *  does not track the release tag that publishes it. */
  version: string;
  /** The release tag that PUBLISHES this archive (`v0.2.25`). */
  tag: string;
  asset: string;
  /** `windows-x86_64` | `linux-x86_64` | `linux-aarch64` | `macos-arm64`. */
  platform: string;
  /** Target tail after the platform tag (`cuda-cuda13`, `hip-rdna2`, `metal`);
   *  empty for a control bundle. */
  variant: string;
  size: number;
  sha256: string;
}

export const STRATA_REPO = 'Niko1221/Strata';

/** Canonical download URL — the asset's OWN tag, never `/releases/latest`. */
export function strataPackageUrl(row: StrataPackage): string {
  return `https://github.com/${STRATA_REPO}/releases/download/${encodeURIComponent(row.tag)}/${encodeURIComponent(row.asset)}`;
}

/** Numeric dot compare (`v0.2.9` < `v0.2.28`); a non-numeric segment counts as 0. */
function tagParts(tag: string): number[] {
  return tag.replace(/^v/i, '').split(/[.-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
}

function compareTags(a: string, b: string): number {
  const left = tagParts(a);
  const right = tagParts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The release tag the console shows for this engine: the newest release that
 * published a front-end bundle. That is the vendor's app tag, which is what an
 * operator recognises; the engine archive itself may live on an older tag and
 * is addressed by its own row.
 */
export function strataReleaseTag(): string {
  const rows = strataPackages();
  const controls = rows.filter((row) => row.kind === 'control');
  const pool = controls.length > 0 ? controls : rows;
  let newest = '';
  for (const row of pool) {
    if (!newest || compareTags(row.tag, newest) > 0) newest = row.tag;
  }
  return newest;
}

/**
 * The table the resolvers read. Resolution happens at CALL time, so a test can
 * pin its own rows — it serves fixtures whose bytes it can hash, never the
 * vendor's real archives — without rewriting the generated file.
 */
let tableOverride: StrataPackage[] | null = null;

export function strataPackages(): StrataPackage[] {
  return tableOverride ?? STRATA_PACKAGES;
}

export function setStrataPackagesForTests(rows: StrataPackage[] | null): void {
  tableOverride = rows;
}

export const STRATA_PACKAGES: StrataPackage[] = [
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-linux-aarch64-cuda-cuda13.tar.gz","platform":"linux-aarch64","variant":"cuda-cuda13","size":584609119,"sha256":"a2fb03996e0b85e6b3dcf0f4e237c2308154a5a78faf730b33844385be1ec40d"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-linux-x86_64-cuda-cuda12.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda12","size":822941039,"sha256":"cd273b6d354f6e0cc96fe71fde543b5b18e484b7e407b964c2151d6b76de9676"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-linux-x86_64-cuda-cuda13.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda13","size":612551028,"sha256":"cb26b74a4e62b0f820e600e3dad0d30d33bb69f8de0f2ad3916f9c882cee41a2"},
  {"kind":"engine","version":"0.1.70","tag":"v0.2.23","asset":"strata-engine-0.1.70-linux-x86_64-cuda12-noavx2-experimental.tar.gz","platform":"linux-x86_64","variant":"cuda12-noavx2-experimental","size":780832554,"sha256":"7b12e02fcbe22144c5164333fd8684b2073e41228df4267add6b401e9890c8d1"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-linux-x86_64-hip-halo.tar.gz","platform":"linux-x86_64","variant":"hip-halo","size":271278018,"sha256":"0f23bf7e320f691dd4f4ddeaebee827f9d7fa456da57318da94502a2ebb18454"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-linux-x86_64-hip-rx6000.tar.gz","platform":"linux-x86_64","variant":"hip-rx6000","size":191964205,"sha256":"c1f8a2871c185d1dec88277ce48fff89ec87e4d2e2157b3b2a9acf93a73d679e"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-linux-x86_64-hip-rx7900.tar.gz","platform":"linux-x86_64","variant":"hip-rx7900","size":277724395,"sha256":"710a34c254cd4e0e27b00650b4e54617ab3787726b68f5ac8f85af8c14e7b7ef"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-linux-x86_64-hip-rx9070.tar.gz","platform":"linux-x86_64","variant":"hip-rx9070","size":639127054,"sha256":"845192cb9234cdaec65449daa37a48cb52b50ef92862e47a73f1167d86d9e1b8"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-linux-x86_64-sycl.tar.gz","platform":"linux-x86_64","variant":"sycl","size":189347826,"sha256":"753c8b052b244387c746947045c07a2d773f33614039d4f63ca831910d4da013"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-macos-arm64-metal.tar.gz","platform":"macos-arm64","variant":"metal","size":2831227,"sha256":"16dd2e3ab8881bdfb321d6eb444fbd8904e66ca1043a7b37bd4b8e106d2c4f14"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-windows-x86_64-cuda-cuda12.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda12","size":754508931,"sha256":"0283ac99a37ba8e8bae245d0a7a2934aac5358c604b42ef97fa8825261280944"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-windows-x86_64-cuda-cuda13.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda13","size":513439435,"sha256":"565f9ef08481ea807edc19f9ea6f9b30356758089c0eb2bf6265e84c3379b186"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-windows-x86_64-hip-rdna2.tar.gz","platform":"windows-x86_64","variant":"hip-rdna2","size":167481121,"sha256":"f27a226bae58a19f7f16c8d3309cd56d10b7023860b76476935c519a035f84a9"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-windows-x86_64-hip-rdna3.tar.gz","platform":"windows-x86_64","variant":"hip-rdna3","size":220461979,"sha256":"55bd55a729fa67bde219ad9d8ac291d5169f38830e293ec09b9911983004c245"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-windows-x86_64-hip-rx9070.tar.gz","platform":"windows-x86_64","variant":"hip-rx9070","size":537109701,"sha256":"9557858bda6703e7b6b6151cedc77afc527adbc4c8450d45ea763964c7ae5618"},
  {"kind":"engine","version":"0.1.73","tag":"v0.2.25","asset":"strata-engine-0.1.73-windows-x86_64-sycl.tar.gz","platform":"windows-x86_64","variant":"sycl","size":45275439,"sha256":"9a23598a48bb5ded8a05ce300bd2ee2cf2b8707a425eddde62e9671886f15ec5"},
  {"kind":"control","version":"0.1.75.2","tag":"v0.2.28","asset":"strata-control-0.1.75.2-linux-aarch64.tar.gz","platform":"linux-aarch64","variant":"","size":80099375,"sha256":"0b733ce13938bbbfdda06b81408337028f393f79b504c1ae851f1a62d228e5f7"},
  {"kind":"control","version":"0.1.75.2","tag":"v0.2.28","asset":"strata-control-0.1.75.2-linux-x86_64.tar.gz","platform":"linux-x86_64","variant":"","size":96533474,"sha256":"f642c09664d6fc4fb8cfea597d933537c5cfc0626ac410881b36f1399ae4998b"},
  {"kind":"control","version":"0.1.75.2","tag":"v0.2.28","asset":"strata-control-0.1.75.2-macos-arm64.tar.gz","platform":"macos-arm64","variant":"","size":43710616,"sha256":"a324198c05f061f955b3f62283e97d9f6104f45b159064bf8d90e4f53d4488bb"},
  {"kind":"control","version":"0.1.75.2","tag":"v0.2.28","asset":"strata-control-0.1.75.2-windows-x86_64.zip","platform":"windows-x86_64","variant":"","size":63516583,"sha256":"dbdf09a219a4bd9268a260120a38e49bd502fc1d3633a83bb60361e9c67c46f1"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-linux-aarch64-cuda-cuda13.tar.gz","platform":"linux-aarch64","variant":"cuda-cuda13","size":552969111,"sha256":"ffd16155b7d2be38d9a7c2b99ea539f72a0dcfee0049d788c81953de096c6210"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-linux-x86_64-cuda-cuda12.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda12","size":618581267,"sha256":"4e69521a14e9a5845b319b8b16b9fdd14a26875837b0814e6ea5f07f8ba5ee1f"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-linux-x86_64-cuda-cuda13.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda13","size":447664657,"sha256":"e411b07ef992be79a64a3af66f92cb53ec58115f25f1dc6b591042832e0e1f99"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-linux-x86_64-hip-halo.tar.gz","platform":"linux-x86_64","variant":"hip-halo","size":96239795,"sha256":"b16d89d593e6ec3448246134ef4f82e9c6657a872e95bcf8020d8384a767e787"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-linux-x86_64-hip-rx6000.tar.gz","platform":"linux-x86_64","variant":"hip-rx6000","size":98501591,"sha256":"c36ddf77f31fdf8e5c1f3cf52d98d99cec07cce44290f5e3de520b1222a470e9"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-linux-x86_64-hip-rx7900.tar.gz","platform":"linux-x86_64","variant":"hip-rx7900","size":108173982,"sha256":"f77a616d907010aeea0747436be7849afa3a6fbbc649bf87d97b66f464a389ab"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-linux-x86_64-hip-rx9070.tar.gz","platform":"linux-x86_64","variant":"hip-rx9070","size":99904955,"sha256":"33b4950494563a1e619b8c967a08db9f04d64788c452fe98a8a808308b7586eb"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-linux-x86_64-sycl.tar.gz","platform":"linux-x86_64","variant":"sycl","size":98303452,"sha256":"bee9b2579dfb5582dbf4ef28a9a9a33ae982d3fc17b86c8b3bddd5b42dfb0830"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-macos-arm64-metal.tar.gz","platform":"macos-arm64","variant":"metal","size":449692,"sha256":"000492ed6826b945a6f56c1470a3fb130cd3baeb5ad600475b950cd00892743f"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-windows-x86_64-cuda-cuda12.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda12","size":590378138,"sha256":"27ce2ff9d01397237078de40a1c88003eef242f4afceab5b74c0e99fd70fed65"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-windows-x86_64-cuda-cuda13.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda13","size":426276406,"sha256":"716de060a5ea64892375de0d40854f430b1aa013f9d305c98077be55779ff511"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-windows-x86_64-hip-rdna2.tar.gz","platform":"windows-x86_64","variant":"hip-rdna2","size":56293313,"sha256":"57f41ea56dbfd5439d972a18b5485dd31b330dd8d6e532fb9b5fa0c2fa55a23a"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-windows-x86_64-hip-rdna3.tar.gz","platform":"windows-x86_64","variant":"hip-rdna3","size":60531083,"sha256":"8b669a8309e018aaa59945b39a1700683b200db625da7486e855fbb823f9bd8d"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-windows-x86_64-hip-rx9070.tar.gz","platform":"windows-x86_64","variant":"hip-rx9070","size":57614077,"sha256":"7b687fbb34da95c33ec1c8cdb974b37c8dd7376b5fac90992a53c408f0cee8d0"},
  {"kind":"shape","shape":"hy4","version":"0.1.67","tag":"v0.2.21","asset":"strata-hy4-0.1.67-windows-x86_64-hip-strix.tar.gz","platform":"windows-x86_64","variant":"hip-strix","size":53393148,"sha256":"e4597fd2f0c76c1b087669998febc6656c3f6bb7c7e39c7739798522bf466fa4"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-linux-aarch64-cuda-cuda13.tar.gz","platform":"linux-aarch64","variant":"cuda-cuda13","size":547256390,"sha256":"2219da3fea2c41d72d721ff148ac1d555a6f1dffd005b6abd071435263b0d23b"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-linux-x86_64-cuda-cuda12.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda12","size":667986515,"sha256":"3253833b3302480619dea38feefcd236f2cfe2b1bbb3edbae242330b59e1df93"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-linux-x86_64-cuda-cuda13.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda13","size":467402705,"sha256":"80ada2c5b61606b2e2d655181b4eabada15b63e38989e840ecd59ba26a1107f4"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-linux-x86_64-hip-halo.tar.gz","platform":"linux-x86_64","variant":"hip-halo","size":94732247,"sha256":"cb05d5dcb4dafd8051b1a728e3c6e48f44074afec74a39833575897936eb3af8"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-linux-x86_64-hip-rx6000.tar.gz","platform":"linux-x86_64","variant":"hip-rx6000","size":95284194,"sha256":"c1c6e3eea01b65fe9983c04826ccd57da35d89fd00d38dec966a061c33ed0a9c"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-linux-x86_64-hip-rx7900.tar.gz","platform":"linux-x86_64","variant":"hip-rx7900","size":97837134,"sha256":"3dce219645e9b55159f010c740456ff2507f77621a064c74c156b25f540a713a"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-linux-x86_64-hip-rx9070.tar.gz","platform":"linux-x86_64","variant":"hip-rx9070","size":96553615,"sha256":"4369b2d2a5e66941e70745a9f47148252fde8fce77aafd82bcaec1fb03c2c440"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-linux-x86_64-sycl.tar.gz","platform":"linux-x86_64","variant":"sycl","size":103941690,"sha256":"405665dbee08296b0e85ee2786eab4e98318dc5cb06a3c8c4635622858014de6"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-macos-arm64-metal.tar.gz","platform":"macos-arm64","variant":"metal","size":1073824,"sha256":"7329a34219d9557ba54ea1342b647e29ae6179691ddd4fde2aeb57aba0ad9cd7"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-windows-x86_64-cuda-cuda12.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda12","size":640701055,"sha256":"239e74bf821e579799da8c64b2677fec7a8b88d6e2c41873e0e6de6ccfab59c7"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-windows-x86_64-cuda-cuda13.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda13","size":445987319,"sha256":"e60431ab33d5bdb13f2380392cd8412097e3ba80a3aca1aaae61acb1e4db9b8e"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-windows-x86_64-hip-rdna2.tar.gz","platform":"windows-x86_64","variant":"hip-rdna2","size":52917388,"sha256":"35b2ff9298ebf48abb9c6f5b574cbc98493ebb6cd13486e38d3a99930c034244"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-windows-x86_64-hip-rdna3.tar.gz","platform":"windows-x86_64","variant":"hip-rdna3","size":55417738,"sha256":"63aba05804d6673db4f354c74005c1c830d20923fa2f688168c9c1e06604f834"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-windows-x86_64-hip-rx9070.tar.gz","platform":"windows-x86_64","variant":"hip-rx9070","size":54205142,"sha256":"bd810d094f62df5ffbcb207dcb6f887bec81114b70d9e0ac4b909f40d15b6d66"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-windows-x86_64-hip-strix.tar.gz","platform":"windows-x86_64","variant":"hip-strix","size":51066431,"sha256":"fa7482a6dc9f406b74198fe87c3ec656c46c7df33e612e8469fd8fe7f564376b"},
  {"kind":"shape","shape":"inkling","version":"0.1.73","tag":"v0.2.25","asset":"strata-inkling-0.1.73-windows-x86_64-sycl.tar.gz","platform":"windows-x86_64","variant":"sycl","size":20142925,"sha256":"8593040e46a42f8d56cbace7f045cb1061e025ec6dfcb3b0e0ab8248cfcf743c"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-linux-aarch64-cuda-cuda13.tar.gz","platform":"linux-aarch64","variant":"cuda-cuda13","size":53828884,"sha256":"32d8eee31e47a2c39f9fd2b2bc40a84d6f997ef7f44173f994af6b1d7536a014"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-linux-x86_64-cuda-cuda12.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda12","size":89298399,"sha256":"6ae3a614bc9461cf29122ba243ae85b83bf86fcdfe8975e69e24f2ef7cda8883"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-linux-x86_64-cuda-cuda13.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda13","size":53895632,"sha256":"93d58427a23caf3206fa3bfcfed9ef039029ba22e03f15432909fd7402ea9e81"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-linux-x86_64-hip.tar.gz","platform":"linux-x86_64","variant":"hip","size":109756354,"sha256":"418a77bce9aae25002b16f21ac190b4f9a619350d91a482bde9c50a7a195a077"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-linux-x86_64-sycl.tar.gz","platform":"linux-x86_64","variant":"sycl","size":34085809,"sha256":"294e77e3db13386bf899518d36c2fddb827c976d2f18f35853e38a29065d7c00"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-macos-arm64-metal.tar.gz","platform":"macos-arm64","variant":"metal","size":408907,"sha256":"9764884075bce55426fd7741b2556040994a256d9b0d82b44893512464a42f97"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-windows-x86_64-cuda-cuda12.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda12","size":89287082,"sha256":"d4da71d1fa13745b2d37b289d422610ab454294c058ba81024032885f9602588"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-windows-x86_64-cuda-cuda13.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda13","size":53715029,"sha256":"4f69e6be41e4fde8099e11c6b949f4dec406b1d995e30419e503b1c8fb8c2111"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-windows-x86_64-hip.tar.gz","platform":"windows-x86_64","variant":"hip","size":16609876,"sha256":"462fed99cfeb7d82dbc1719f2a5426475d40dd3abc646cadf04dbc3a3665c11d"},
  {"kind":"shape","shape":"ling32","version":"0.1.73","tag":"v0.2.25","asset":"strata-ling32-0.1.73-windows-x86_64-sycl.tar.gz","platform":"windows-x86_64","variant":"sycl","size":16373669,"sha256":"1dcae9b42d35adce278717d0ace9373ee81ee4945e74d475dec6085c532e04fa"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-linux-aarch64-cuda-cuda13.tar.gz","platform":"linux-aarch64","variant":"cuda-cuda13","size":612015755,"sha256":"57c1c7feefaa930e06b3bfd9e9aab5d4b88514db6fc7cf529835d6b17e7b528a"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-linux-x86_64-cuda-cuda12.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda12","size":1056982580,"sha256":"402da75673739fbf15d729e980916a20f42b21fada091a20e0eca1ac2b1aeaae"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-linux-x86_64-cuda-cuda13.tar.gz","platform":"linux-x86_64","variant":"cuda-cuda13","size":636434911,"sha256":"61fd7f1596f36665f614ce73c51a9f1321acf59e2cd968e5e1ec03e9c23a7719"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-linux-x86_64-hip-halo.tar.gz","platform":"linux-x86_64","variant":"hip-halo","size":199936670,"sha256":"e838c9e44f7c6cbb52435dddc7bffaa5bccd57df202ab85239f5fb017bdf8759"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-linux-x86_64-hip-rx6000.tar.gz","platform":"linux-x86_64","variant":"hip-rx6000","size":201286774,"sha256":"094a8d6f31d6a9cde42f9da0ba68564f555064d73d622e999c860502511b6e29"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-linux-x86_64-hip-rx7900.tar.gz","platform":"linux-x86_64","variant":"hip-rx7900","size":214382454,"sha256":"2e592fd534ccb19210fc41e7b5be964de907ceef26fad7308448347947edb807"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-linux-x86_64-hip-rx9070.tar.gz","platform":"linux-x86_64","variant":"hip-rx9070","size":383831607,"sha256":"b4a8e5a46c59fc2a0e71105e67ce82e49c1e18ce75e02095795f1f0e3ce8b214"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.74","tag":"v0.2.26","asset":"strata-q4-lite-0.1.74-linux-x86_64-sycl.tar.gz","platform":"linux-x86_64","variant":"sycl","size":190156837,"sha256":"4a1a2d774dc95cc918c828c34cce89a78477ebb1d6757915f6f1de59b26e4c5a"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-macos-arm64-metal.tar.gz","platform":"macos-arm64","variant":"metal","size":2891320,"sha256":"0a77ed0f35b95f894ae6e4d8a1249e34735eed6c156f7875ed823fb60764696f"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-windows-x86_64-cuda-cuda12.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda12","size":1029183555,"sha256":"59d8fa87abcdbda4cdd0793e05d4606ef7c95460de31346fe251672d38e7ed32"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-windows-x86_64-cuda-cuda13.tar.gz","platform":"windows-x86_64","variant":"cuda-cuda13","size":613451733,"sha256":"09c07620d847c1baa2b82956fbd83fad15fd3d1831e06f42c0945c7934c5ab10"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-windows-x86_64-hip-rdna2.tar.gz","platform":"windows-x86_64","variant":"hip-rdna2","size":176304307,"sha256":"6cf2b347ef38aa8618311d71045611d9464347a02d98ab19ee6633ce80f4511a"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-windows-x86_64-hip-rdna3.tar.gz","platform":"windows-x86_64","variant":"hip-rdna3","size":236443677,"sha256":"3be8beba02ca523f817de81324531a0455dceea4c2b7e07280332379507e0ff1"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.75.1","tag":"v0.2.28","asset":"strata-q4-lite-0.1.75.1-windows-x86_64-hip-rx9070.tar.gz","platform":"windows-x86_64","variant":"hip-rx9070","size":545321130,"sha256":"98750732083675ced7a7f6236b22f9f72a7ddb08516a3b6e1831fb06b01d455c"},
  {"kind":"shape","shape":"q4-lite","version":"0.1.74","tag":"v0.2.27","asset":"strata-q4-lite-0.1.74-windows-x86_64-sycl.tar.gz","platform":"windows-x86_64","variant":"sycl","size":49155529,"sha256":"b823e518d0bb9fc8d43ddf9e453036146b7aa3ef18205f92ab420661237b563a"},
];
