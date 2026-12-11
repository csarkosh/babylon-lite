import { ThrowLiteError } from "../lite-error.js";
import { U8, U8C } from "../engine/typed-arrays.js";
import { TU } from "../engine/gpu-flags.js";
import { acquireTexture } from "../resource/texture-acquire.js";
import { releaseTexture } from "../resource/texture-release.js";
import { _getTextureReferenceCount } from "../resource/texture-reference-store.js";
import { getOrCreateSampler } from "../resource/texture-sampler-pool.js";
import { getCompressedFormat } from "./compressed-formats.js";
// src/texture/ktx2-loader.ts
/** KTX2/Basis Universal decoder for glTF KHR_texture_basisu.
*
*  Kept separate from `basis-loader.ts` so existing `.basis` texture scenes do
*  not pay for KTX2 decoder glue. The CDN decoder is still fetched lazily only
*  after an asset declares KHR_texture_basisu.
*/
/** Attempts made by a transcoder WASM fetch before its failure is final. */
var KTX2_WASM_LOAD_ATTEMPTS = 3;
/** Retry a failed transcoder WASM fetch before the decoder sees it. Each transcoder caches the FIRST promise its
*  `LoadWASM` call returns, rejected or not, so a single network hiccup would otherwise fail every later KTX2
*  texture of the page. Idempotent: an already-wrapped loader is left alone. The decoding worker
*  (`_ktx2WorkerMain`) carries its own copy of this wrapper because its body cannot import. */
function retryKtx2WasmLoads(loader) {
	const load = loader.LoadWASM;
	if (typeof load !== "function" || load._ktx2Retry) return;
	const retrying = async (path) => {
		for (let attempt = 1;; attempt++) try {
			return await load.call(loader, path);
		} catch (error) {
			if (attempt >= KTX2_WASM_LOAD_ATTEMPTS) throw error;
			await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
		}
	};
	loader.LoadWASM = Object.assign(retrying, { _ktx2Retry: true });
}
var _ktx2DecoderUrl = "https://cdn.babylonjs.com/v9.32.1/babylon.ktx2Decoder.js";
var _ktx2WasmUrls = null;
/** Override the URL of the KTX2/Basis decoder script (and, optionally, the URLs of the WASM/JS transcoder
*  modules it pulls). Call before the first KHR_texture_basisu texture loads. */
function setKtx2DecoderUrl(url, wasmUrls) {
	_ktx2DecoderUrl = url;
	_ktx2WasmUrls = wasmUrls ?? null;
}
var _ktx2DecoderPromise = null;
var _ktx2DecoderSource = null;
/** @internal Install (or clear, with null) the decoder source `loadKtx2Decoder` hands out instead of the main-thread decoder. */
function _setKtx2DecoderSource(source) {
	_ktx2DecoderSource = source;
}
/** @internal The decoder script URL and transcoder module overrides set by `setKtx2DecoderUrl`. */
function _getKtx2DecoderUrls() {
	return {
		url: _ktx2DecoderUrl,
		wasmUrls: _ktx2WasmUrls
	};
}
var GL_RGBA8 = 32856;
var GL_R8 = 33321;
var GL_RG8 = 33323;
/** @internal RGBA8 (uncompressed) transcode caps — used by the tree-shakeable 2D-array KTX2 helper. */
var RGBA_CAPS = {
	astc: false,
	bptc: false,
	s3tc: false,
	pvrtc: false,
	etc2: false,
	etc1: false
};
/** Build the decoder's transcode-target caps from the device's enabled compressed-texture features, so the
*  Basis transcoder emits a GPU-compressed format (BC7/BC3/ETC2/ASTC) instead of uncompressed RGBA8 — a few
*  times less data to upload (writeTexture) and to keep resident in VRAM. Mirrors basis-loader.ts's format
*  selection. Falls back to RGBA8 automatically on devices without any compression feature (all caps false).
*  PVRTC is intentionally false (WebGPU does not expose it). */
function deviceKtx2Caps(engine) {
	const f = engine._device.features;
	const bc = f.has("texture-compression-bc");
	const etc2 = f.has("texture-compression-etc2");
	return {
		astc: f.has("texture-compression-astc"),
		bptc: bc,
		s3tc: bc,
		pvrtc: false,
		etc2,
		etc1: etc2
	};
}
/** @internal Load (once) and cache the shared KTX2/Basis decoder, honoring `setKtx2DecoderUrl` — or hand out the
*  decoder of an enabled opt-in mode (`enableKtx2WorkerDecoding`). */
function loadKtx2Decoder() {
	if (_ktx2DecoderSource) return _ktx2DecoderSource();
	if (_ktx2DecoderPromise) return _ktx2DecoderPromise;
	_ktx2DecoderPromise = new Promise((resolve, reject) => {
		const w = globalThis;
		const init = () => {
			const mod = w.KTX2DECODER;
			if (!mod) {
				reject(/* @__PURE__ */ new Error("KTX2: decoder global KTX2DECODER not found after script load"));
				return;
			}
			mod.MSCTranscoder.UseFromWorkerThread = false;
			mod.WASMMemoryManager.LoadBinariesFromCurrentThread = true;
			retryKtx2WasmLoads(mod.WASMMemoryManager);
			if (_ktx2WasmUrls) {
				const m = mod;
				for (const tName of Object.keys(_ktx2WasmUrls)) {
					const t = m[tName];
					if (t) for (const prop of Object.keys(_ktx2WasmUrls[tName])) t[prop] = _ktx2WasmUrls[tName][prop];
				}
			}
			resolve(new mod.KTX2Decoder());
		};
		if (w.KTX2DECODER) {
			init();
			return;
		}
		const script = document.createElement("script");
		script.src = _ktx2DecoderUrl;
		script.async = true;
		script.onload = init;
		script.onerror = () => reject(/* @__PURE__ */ new Error(`KTX2: failed to load ${script.src}`));
		document.head.appendChild(script);
	});
	_ktx2DecoderPromise.catch(() => {
		_ktx2DecoderPromise = null;
	});
	return _ktx2DecoderPromise;
}
/** @internal Map a linear GPU format to its sRGB twin (identity when there is none). Shared with
*  texture-array.ts so the KTX2 array path resolves formats exactly like the 2D path. */
function srgbFormat(format) {
	switch (format) {
		case "rgba8unorm": return "rgba8unorm-srgb";
		case "bc1-rgba-unorm": return "bc1-rgba-unorm-srgb";
		case "bc2-rgba-unorm": return "bc2-rgba-unorm-srgb";
		case "bc3-rgba-unorm": return "bc3-rgba-unorm-srgb";
		case "bc7-rgba-unorm": return "bc7-rgba-unorm-srgb";
		case "etc2-rgb8unorm": return "etc2-rgb8unorm-srgb";
		case "etc2-rgb8a1unorm": return "etc2-rgb8a1unorm-srgb";
		case "etc2-rgba8unorm": return "etc2-rgba8unorm-srgb";
		case "astc-4x4-unorm": return "astc-4x4-unorm-srgb";
		case "astc-5x4-unorm": return "astc-5x4-unorm-srgb";
		case "astc-5x5-unorm": return "astc-5x5-unorm-srgb";
		case "astc-6x5-unorm": return "astc-6x5-unorm-srgb";
		case "astc-6x6-unorm": return "astc-6x6-unorm-srgb";
		case "astc-8x5-unorm": return "astc-8x5-unorm-srgb";
		case "astc-8x6-unorm": return "astc-8x6-unorm-srgb";
		case "astc-8x8-unorm": return "astc-8x8-unorm-srgb";
		case "astc-10x5-unorm": return "astc-10x5-unorm-srgb";
		case "astc-10x6-unorm": return "astc-10x6-unorm-srgb";
		case "astc-10x8-unorm": return "astc-10x8-unorm-srgb";
		case "astc-10x10-unorm": return "astc-10x10-unorm-srgb";
		case "astc-12x10-unorm": return "astc-12x10-unorm-srgb";
		case "astc-12x12-unorm": return "astc-12x12-unorm-srgb";
		default: return format;
	}
}
/** @internal Map an uncompressed transcode target (a GL internal format) to its WebGPU format + stride. */
function uncompressedInfo(glFormat) {
	switch (glFormat) {
		case GL_RGBA8: return {
			format: "rgba8unorm",
			bytesPerPixel: 4
		};
		case GL_R8: return {
			format: "r8unorm",
			bytesPerPixel: 1
		};
		case GL_RG8: return {
			format: "rg8unorm",
			bytesPerPixel: 2
		};
		default: return null;
	}
}
function validateDecoded(decoded) {
	if (decoded.errors) ThrowLiteError(972, decoded.errors);
	if (!decoded.mipmaps.length) ThrowLiteError(973);
	for (let i = 0; i < decoded.mipmaps.length; i++) if (!decoded.mipmaps[i]?.data) ThrowLiteError(974, i);
	return decoded.mipmaps;
}
/** @internal Sampler shared by every codec-decoded KTX2 texture, 2D or array. */
function makeSampler(engine, mipCount) {
	return getOrCreateSampler(engine, {
		addressModeU: "repeat",
		addressModeV: "repeat",
		minFilter: "linear",
		magFilter: "linear",
		mipmapFilter: mipCount > 1 ? "linear" : "nearest",
		maxAnisotropy: mipCount > 1 ? 4 : 1
	});
}
function uploadCompressed(engine, mips, format, sRGB) {
	if (!engine._device.features.has(format.feature)) ThrowLiteError(975, format.feature);
	const width = mips[0].width;
	const height = mips[0].height;
	const texture = engine._device.createTexture({
		size: {
			width,
			height
		},
		format: sRGB ? srgbFormat(format.gpuFormat) : format.gpuFormat,
		mipLevelCount: mips.length,
		usage: TU.TEXTURE_BINDING | TU.COPY_DST
	});
	for (let level = 0; level < mips.length; level++) {
		const mip = mips[level];
		const blocksPerRow = Math.ceil(mip.width / format.blockW);
		const rowBytes = blocksPerRow * format.blockBytes;
		const copyW = blocksPerRow * format.blockW;
		const copyH = Math.ceil(mip.height / format.blockH) * format.blockH;
		engine._device.queue.writeTexture({
			texture,
			mipLevel: level
		}, mip.data, { bytesPerRow: rowBytes }, {
			width: copyW,
			height: copyH
		});
	}
	const tex2d = {
		texture,
		view: texture.createView(),
		sampler: makeSampler(engine, mips.length),
		width,
		height,
		invertY: true
	};
	acquireTexture(tex2d);
	return tex2d;
}
function uploadUncompressed(engine, mips, info, sRGB) {
	const width = mips[0].width;
	const height = mips[0].height;
	const texture = engine._device.createTexture({
		size: {
			width,
			height
		},
		format: sRGB ? srgbFormat(info.format) : info.format,
		mipLevelCount: mips.length,
		usage: TU.TEXTURE_BINDING | TU.COPY_DST
	});
	for (let level = 0; level < mips.length; level++) {
		const mip = mips[level];
		const expected = mip.width * mip.height * info.bytesPerPixel;
		if (mip.data.length !== expected) ThrowLiteError(976, level, mip.data.length, expected);
		engine._device.queue.writeTexture({
			texture,
			mipLevel: level
		}, mip.data, { bytesPerRow: mip.width * info.bytesPerPixel }, {
			width: mip.width,
			height: mip.height
		});
	}
	const tex2d = {
		texture,
		view: texture.createView(),
		sampler: makeSampler(engine, mips.length),
		width,
		height,
		invertY: true
	};
	acquireTexture(tex2d);
	return tex2d;
}
/** @internal Load the decoder and transcode `buffer` with the device's compression caps. The seam other
*  texture modules build on (mirrors Babylon.js `KhronosTextureContainer2._decodeAsync`) so they never touch
*  the decoder script glue themselves. Transcodes to the best GPU-supported compressed format (or RGBA8 on
*  devices without one): the compressed path uploads a few times less data than uncompressed RGBA8 and keeps
*  the texture compressed in VRAM. */
async function decodeKtx2Async(engine, buffer) {
	const decoded = await (await loadKtx2Decoder()).decode(new U8(buffer), deviceKtx2Caps(engine));
	validateDecoded(decoded);
	return decoded;
}
/** Decode a KTX2 texture with the current WebGPU compression caps and upload the
*  decoder-provided full mip chain directly to a Texture2D.
*
*  dayhike: `options` (the model loader's `maxTextureSize` and `shareTextures`) is read only here; unset, the texture is the
*  decoder's whole chain and its own. */
async function uploadKtx2Texture2D(engine, buffer, sRGB, options) {
	if (options?.shareTextures) return shareKtx2Texture(engine, buffer, sRGB, options.maxTextureSize > 0 ? options.maxTextureSize : 0);
	return uploadKtx2Capped(engine, buffer, sRGB, options?.maxTextureSize > 0 ? options.maxTextureSize : 0);
}
/** dayhike: the first stored level that fits `cap` (its larger side at most `cap`, and a whole number of blocks), or the
*  chain as it is when none does: a single level, or levels that all exceed the cap. Levels are skipped, never rescaled. */
function levelsUnder(mips, cap, blockW, blockH) {
	if (!cap || mips.length < 2 || Math.max(mips[0].width, mips[0].height) <= cap) return mips;
	for (let level = 1; level < mips.length; level++) {
		const mip = mips[level];
		if (Math.max(mip.width, mip.height) <= cap && mip.width % blockW === 0 && mip.height % blockH === 0) return mips.slice(level);
	}
	return mips;
}
async function uploadKtx2Capped(engine, buffer, sRGB, cap) {
	const decoded = await decodeKtx2Async(engine, buffer);
	const compressed = getCompressedFormat(decoded.transcodedFormat);
	const mips = cap ? levelsUnder(decoded.mipmaps, cap, compressed?.blockW ?? 1, compressed?.blockH ?? 1) : decoded.mipmaps;
	if (compressed) return uploadCompressed(engine, mips, compressed, sRGB);
	const uncompressed = uncompressedInfo(decoded.transcodedFormat);
	if (uncompressed) return uploadUncompressed(engine, mips, uncompressed, sRGB);
	ThrowLiteError(977, decoded.transcodedFormat.toString(16));
}
/** dayhike: the textures `shareTextures` made, by device then by the image's bytes. Each entry holds the promise of the first
*  upload and so what a second load of the same image finds, whether the first has finished or not. */
var _sharedKtx2 = /* @__PURE__ */ new WeakMap();
/** dayhike: the key of an image: SHA-256 of its bytes (no copy of the bytes is kept: a copy of every image would hold in
*  the page what sharing saves on the GPU), its colour space and the size cap. The format and sampler follow from these on
*  one device. Null where the page has no digest (an insecure context): the image is then not shared. */
async function sharedKtx2Key(buffer, sRGB, cap) {
	const subtle = globalThis.crypto?.subtle;
	if (!subtle) return null;
	const digest = new U8(await subtle.digest("SHA-256", buffer));
	let hex = "";
	for (let i = 0; i < digest.length; i++) hex += (digest[i] + 256).toString(16).slice(1);
	return `${hex}:${buffer.byteLength}:${sRGB ? 1 : 0}:${cap}`;
}
/** dayhike: a holder of a shared texture. Its own `Texture2D` over the one GPU texture, counted once, so a holder that keeps
*  or lets go of its texture by object (a set of the textures it holds) neither lets go of nor keeps another holder's. */
function holdSharedTexture(tex) {
	acquireTexture(tex);
	return { ...tex };
}
async function shareKtx2Texture(engine, buffer, sRGB, cap) {
	const key = await sharedKtx2Key(buffer, sRGB, cap);
	if (key === null) return uploadKtx2Capped(engine, buffer, sRGB, cap);
	let store = _sharedKtx2.get(engine._device);
	if (!store) _sharedKtx2.set(engine._device, store = /* @__PURE__ */ new Map());
	const found = store.get(key);
	if (found) try {
		const tex = await found;
		if ((_getTextureReferenceCount(tex.texture) ?? 0) > 0) return holdSharedTexture(tex);
	} catch {}
	const made = uploadKtx2Capped(engine, buffer, sRGB, cap);
	store.set(key, made);
	made.then((tex) => _settledKtx2.set(made, tex), () => {
		if (store.get(key) === made) store.delete(key);
	});
	return made;
}
/** dayhike: the texture each upload of the store came to, once it has: read by `holdSharedTextures`, which cannot wait. */
var _settledKtx2 = /* @__PURE__ */ new WeakMap();
/** dayhike: one more holder on every texture `shareTextures` made on the engine's device that a holder still has: a
*  device kept for the next engine (`disposeEngine(engine, { keepDevice: true })`) keeps them through the first engine's
*  letting go, so a load on the next finds them by their bytes and uploads nothing. Each is held by a `Texture2D` of
*  its own (as a load's holder is), and `release` lets go of each once. An upload not finished is not held. */
function holdSharedTextures(engine) {
	const textures = [];
	const store = _sharedKtx2.get(engine._device);
	if (store) for (const made of store.values()) {
		const tex = _settledKtx2.get(made);
		if (!tex || (_getTextureReferenceCount(tex.texture) ?? 0) <= 0) continue;
		acquireTexture(tex);
		textures.push({ ...tex });
	}
	let held = true;
	return {
		textures,
		release() {
			if (!held) return;
			held = false;
			for (const tex of textures) releaseTexture(tex);
		}
	};
}
/** Fetch and decode a standalone KTX2 (Basis Universal) texture from a URL into a Texture2D, transcoded to the
*  device's best GPU-compressed format (BC7/ETC2/ASTC) so it STAYS compressed in VRAM (a few times less than the
*  uncompressed RGBA8 `loadTexture2D` always uploads). Mirrors `loadKtxTexture2D` (KTX1) for app textures that
*  live outside a glTF. Requires the KTX2 decoder (configure self-hosting via `setKtx2DecoderUrl`). `sRGB`
*  selects the `*-srgb` GPU format (default false: raw/linear sampling, matching `loadTexture2D`'s `srgb:false`).
*  The decoder uploads the stored mips as-is (no V-flip), so author the .ktx2 in the orientation you want. */
async function loadKtx2Texture2D(engine, url, sRGB = false) {
	const resp = await fetch(url);
	if (!resp.ok) ThrowLiteError(978, resp.status, url);
	return uploadKtx2Texture2D(engine, await resp.arrayBuffer(), sRGB);
}
/** Decode the first mip level of a KTX2 texture into an ImageBitmap so glTF
*  material extensions can reuse the core image upload path. */
async function decodeKtx2ImageBitmapFromBuffer(buffer) {
	const mip0 = validateDecoded(await (await loadKtx2Decoder()).decode(new U8(buffer), RGBA_CAPS, { forceRGBA: true }))[0];
	if (mip0.data.length !== mip0.width * mip0.height * 4) ThrowLiteError(979);
	const pixels = new U8C(mip0.data.length);
	pixels.set(mip0.data);
	return createImageBitmap(new ImageData(pixels, mip0.width, mip0.height));
}
export { RGBA_CAPS, holdSharedTextures, _getKtx2DecoderUrls, _setKtx2DecoderSource, decodeKtx2Async, decodeKtx2ImageBitmapFromBuffer, loadKtx2Decoder, loadKtx2Texture2D, makeSampler, setKtx2DecoderUrl, srgbFormat, uncompressedInfo, uploadKtx2Texture2D };

//# sourceMappingURL=ktx2-loader.js.map