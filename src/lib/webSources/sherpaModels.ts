/**
 * Every static internet location the optional speaker-labelling install
 * (lib/diarize/sherpa.ts) pulls from: the sherpa-onnx prebuilt binaries and
 * the two models diarization needs. One file, for the same reason
 * whisperModels.ts is one file - a moved repo has exactly one place to look.
 *
 * Everything is pinned, binary *and* models, with SHA-256s. sherpa-onnx
 * publishes a release every week or two and renames asset variants between
 * them often enough that "latest" would be a moving target for a download
 * vno has to find by exact name.
 */

export const SHERPA_VERSION = "v2.0.3";
export const SHERPA_REPO = "k2-fsa/sherpa-onnx";

const GITHUB_DOWNLOAD = `https://github.com/${SHERPA_REPO}/releases/download`;

/** One prebuilt sherpa-onnx archive. */
export interface SherpaAsset {
  name: string;
  sha256: string;
}

/**
 * The archive for this platform, or null where no prebuilt one exists.
 *
 * `-no-tts` throughout: the TTS half of the toolkit is most of the download
 * and diarization needs none of it. On Windows it's the `MT` (static CRT)
 * build, because the `MD` one needs the Visual C++ redistributable installed
 * and fails with a missing-DLL dialog when it isn't - exactly the failure a
 * background transcription job can't show anyone.
 */
export function sherpaAsset(platform: NodeJS.Platform = process.platform, arch: string = process.arch): SherpaAsset | null {
  const key = `${platform}-${arch}`;
  const v = SHERPA_VERSION;
  switch (key) {
    case "win32-x64":
      return { name: `sherpa-onnx-${v}-win-x64-shared-MT-Release-no-tts.tar.bz2`, sha256: "e1536db1fcd1dde829f3cf26dfdbf60909aee6984983f6cd16b03b1352ac43fc" };
    case "win32-arm64":
      return { name: `sherpa-onnx-${v}-win-arm64-shared-MT-Release-no-tts.tar.bz2`, sha256: "8dadd101f017f3d70e076ac766d7cd0ce66ae7e4036f76d36567fb0573899dea" };
    case "darwin-arm64":
    case "darwin-x64":
      return { name: `sherpa-onnx-${v}-osx-universal2-shared-no-tts.tar.bz2`, sha256: "9fa9f41b28b961a32ff538ae640dd54f7e92c3c2942d1a41728f36153e747ce5" };
    case "linux-x64":
      return { name: `sherpa-onnx-${v}-linux-x64-shared-no-tts.tar.bz2`, sha256: "c16987540bc90cd10bab271023b2dcfb0864892b5af74cb1c9a9c7f1c4efe3af" };
    case "linux-arm64":
      return { name: `sherpa-onnx-${v}-linux-aarch64-shared-cpu.tar.bz2`, sha256: "c42748225180235bdd4ba10f8c4575b54beb8d5b26a5303bb3051026a0fe4e53" };
    default:
      return null;
  }
}

export function sherpaAssetUrl(asset: SherpaAsset): string {
  return `${GITHUB_DOWNLOAD}/${SHERPA_VERSION}/${asset.name}`;
}

/**
 * pyannote segmentation 3.0 - decides *where* someone is speaking. Ships as
 * an archive holding both `model.onnx` and `model.int8.onnx`; vno uses the
 * int8 one, which is a quarter of the size, measurably faster, and labels
 * the same speakers on sherpa-onnx's own four-speaker test file.
 */
export const SEGMENTATION_MODEL = {
  archive: "sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
  url: `${GITHUB_DOWNLOAD}/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2`,
  sha256: "24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488",
  /** The file inside the archive that's actually used. */
  file: "model.int8.onnx",
  /** Where it's kept under models/, so the two archive members can't collide with anything else. */
  dir: "pyannote-segmentation-3-0",
};

/**
 * The speaker-embedding model - decides *who* each stretch of speech is.
 * NeMo TitaNet small: the fastest of the documented options (RTF ~0.07 on
 * four threads, so an hour of audio in about four minutes), and voice
 * identity is close enough to language-independent that the "en" in its name
 * doesn't stop it separating Hindi speakers. Note the release tag really is
 * spelled "recongition" upstream.
 */
export const EMBEDDING_MODEL = {
  file: "nemo_en_titanet_small.onnx",
  url: `${GITHUB_DOWNLOAD}/speaker-recongition-models/nemo_en_titanet_small.onnx`,
  sha256: "ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e",
  approxBytes: 40_257_283,
};
