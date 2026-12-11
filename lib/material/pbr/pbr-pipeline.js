import { CW } from "../../engine/gpu-flags.js";
import "../../engine/render-target.js";
import { targetSignatureKey } from "../../engine/render-target-signature.js";
import { getSceneBindGroupLayout } from "../../render/scene-helpers.js";
import "../mesh-features.js";
import { PBR2_ESM_SHADOW_OUTPUT, PBR2_NO_COLOR_OUTPUT } from "./pbr-flag-bits.js";
import { _getPbrExtsSorted } from "./pbr-flags.js";
import { _getAlphaToCoverageResolver } from "../../render/alpha-to-coverage-hook.js";
import { _rightHanded } from "#coordinate-system";
import { _beginPipelineWait, _endPipelineWait, _mayAskPipeline, _notePipelineWait, _putOffPipelineAsk, _whenPipelinesIdle } from "../../engine/engine.js";
// src/material/pbr/pbr-pipeline.ts
/** Dynamic PBR pipeline builder — creates and caches GPU render pipelines
*  based on per-mesh PBR feature flags + ComposedShader from the fragment system.
*
*  Two-tier cache:
*   - Shader bindings (BGLs + composed shader + per-sig pipeline cache) keyed by
*     `(features, features2)`. Sig-independent.
*   - Pipelines live inside each `_PbrShaderBindings`, keyed by `targetSignatureKey(sig)`.
*/
/** Stencil resolver, installed only by `enableMaterialStencil`. Module-local with a single exported setter:
*  when `enableMaterialStencil` is absent from the bundle the setter tree-shakes, the bundler proves this is
*  always null, and every stencil branch below folds away — stencil-free PBR scenes stay byte-identical. */
var _stencilResolver = null;
/** @internal Install the stencil resolver into the PBR pipeline (called by `enableMaterialStencil`). */
function _installPbrStencilResolver(resolve) {
	_stencilResolver = resolve;
}
/** Fallback-texture resolver, installed only by `createPbrMaterial` (called on every
*  use). Provides the shared 1×1 white default for a factor-only material's baseColor /
*  ORM slots (the shader always samples both). Module-local with a single exported setter:
*  glTF-only scenes never call `createPbrMaterial`, so the setter tree-shakes, the bundler
*  proves this is always null, and the `?? _pbrFallbackResolver?.(engine)` reads below fold
*  away — loader-driven PBR scenes (e.g. BoomBox) stay byte-identical. */
var _pbrFallbackResolver = null;
/** @internal Install the factor-only fallback-texture resolver (called by `createPbrMaterial`). */
function _installPbrFallbackResolver(resolve) {
	_pbrFallbackResolver = resolve;
}
/** IBL fallback resolver installed only by `enablePbrLocalCubemap`, keeping local
* fallback resolution behind the opt-in feature seam. */
var _pbrIblFallbackResolver = null;
/** @internal */
function _installPbrIblFallbackResolver(resolve) {
	_pbrIblFallbackResolver = resolve;
}
var bindingContext = null;
/** @internal Lazy scalar transport; null folds out of consumers without a scene-binding extension. */
var _pbrBindingIdentity = null;
/** @internal Auxiliary binding lifetime collections are allocated only by opted-in extensions. */
var _createPbrBindingDisposers = null;
/** @internal Install generic context transport without unconditional per-scene property reads or allocation. */
function _installPbrBindingContext(augment) {
	const previous = bindingContext;
	bindingContext = previous ? (context, id, disposers) => {
		previous(context, id, disposers);
		augment(context, id, disposers);
	} : augment;
	_pbrBindingIdentity = (id) => id;
	_createPbrBindingDisposers = () => [];
}
/** Whether a forward pass's PBR pipelines are made with `createRenderPipelineAsync` (`enableAsyncPbrPipelines`). */
var _asyncPbrPipelines = false;
/**
* Make PBR render pipelines off the main thread. A mesh whose pipeline is still compiling is
* left out of a forward pass's draw list and joins it on the frame after the pipeline is ready,
* instead of holding its first frame while the pipeline compiles. Process-global; call before
* the first frame. A pipeline that fails to compile is made again the synchronous way, so its
* error reaches the device's error handler as before.
*/
function enableAsyncPbrPipelines() {
	_asyncPbrPipelines = true;
}
/** Resolves when no PBR pipeline is compiling (at once if none is). Draw a frame first: pipelines are asked for as draw lists are built. */
function whenPbrPipelinesIdle() {
	// dayhike: the count is the engine's, of every pipeline asked for off the main thread (`_beginPipelineWait`).
	return _whenPipelinesIdle();
}
var _bindingsCache = /* @__PURE__ */ new Map();
var _cachedDevice = null;
function ensureDevice(engine) {
	if (_cachedDevice !== engine._device) {
		_bindingsCache.clear();
		_cachedDevice = engine._device;
	}
}
/** Clear the pipeline cache. Must be called when a GPU device is destroyed. */
function clearPbrPipelineCache() {
	_bindingsCache.clear();
	_cachedDevice = null;
}
var _cacheHolders = /* @__PURE__ */ new WeakSet();
var _cacheHolderCount = 0;
/** A scene that draws with PBR holds the cache, which is the page's: it is cleared when the last scene that holds it
*  is let go, and not when any one is. A scene made for one picture and disposed (a bake, a probe) cleared it under
*  every scene still drawing, whose next build then made each of its pipelines again. */
function holdPbrPipelineCache(scene) {
	if (_cacheHolders.has(scene)) return;
	_cacheHolders.add(scene);
	_cacheHolderCount++;
	scene._disposables.push(() => {
		if (_cacheHolders.delete(scene) && --_cacheHolderCount === 0) clearPbrPipelineCache();
	});
}
// dayhike: the page can hold the cache too, while a device outlives the engine that drew with it: between one engine's
// last scene and the next engine's first, the count reached 0 and the next engine made every pipeline again.
/** Hold the PBR pipeline cache though no scene holds it, while a device is kept for another engine
*  (`disposeEngine(engine, { keepDevice: true })`). Returns the function that lets go: the cache is cleared then if no
*  scene holds it. Letting go twice is harmless. A different device still clears it. */
function keepPbrPipelineCache() {
	_cacheHolderCount++;
	let held = true;
	return () => {
		if (!held) return;
		held = false;
		if (--_cacheHolderCount === 0) clearPbrPipelineCache();
	};
}
/** Get-or-build the sig-independent PBR shader bindings. Used at renderable build time
*  so per-mesh bind groups can be created BEFORE any sig is known. */
function getOrCreatePbrBindings(engine, features, features2, meshFeatures, sceneFeatures, composed, shaderKey = "", stencil = null) {
	ensureDevice(engine);
	const resolvedStencil = stencil && _stencilResolver ? _stencilResolver(stencil) : null;
	const key = `${features}:${features2}:${meshFeatures}:${sceneFeatures}:${shaderKey}${resolvedStencil ? resolvedStencil._key : ""}`;
	const cached = _bindingsCache.get(key);
	if (cached) return cached;
	const device = engine._device;
	const meshBGL = device.createBindGroupLayout(composed._meshBGLDescriptor);
	let shadowBGL = null;
	if (composed._shadowBGLDescriptor) shadowBGL = device.createBindGroupLayout(composed._shadowBGLDescriptor);
	const bindings = {
		_features: features,
		_features2: features2,
		_meshFeatures: meshFeatures,
		_meshBGL: meshBGL,
		_shadowBGL: shadowBGL,
		_composed: composed,
		_pipelines: /* @__PURE__ */ new Map()
	};
	if (resolvedStencil) bindings._stencil = resolvedStencil._desc;
	_bindingsCache.set(key, bindings);
	return bindings;
}
/** Get-or-build the sig-specific pipeline on top of a PBR shader bindings. Called at bind() time.
*  With `mayWait` and `enableAsyncPbrPipelines`, a pipeline not made yet is started off the main
*  thread and `null` is returned until it is ready. */
function getOrCreatePbrPipeline(engine, sig, bindings, material, mayWait) {
	ensureDevice(engine);
	const alphaToCoverageResolver = _getAlphaToCoverageResolver();
	const useAlphaToCoverage = sig._sampleCount > 1 && !!alphaToCoverageResolver?.(material);
	const key = `${targetSignatureKey(sig)}${useAlphaToCoverage ? ":a2c" : ""}`;
	const cached = bindings._pipelines.get(key);
	if (cached) return cached;
	const later = mayWait && _asyncPbrPipelines && !bindings._syncKeys?.has(key);
	if (later && bindings._pendingKeys?.has(key)) {
		// dayhike: the task that built this draw can wait for the pipeline (`whenRenderTaskPipelinesIdle`).
		_notePipelineWait(bindings._pendingWaits?.get(key) ?? null);
		return null;
	}
	// dayhike: past the frame's bound on asks (`setPipelineAsksPerFrame`) the draw waits for a frame after, its modules too.
	if (later && !_mayAskPipeline()) {
		_putOffPipelineAsk();
		return null;
	}
	const device = engine._device;
	const { _features: features, _features2: features2, _composed: composed } = bindings;
	const esmShadowOutput = (features2 & PBR2_ESM_SHADOW_OUTPUT) !== 0;
	const hasAlpha = !esmShadowOutput && (features & 64) !== 0;
	const hasDoubleSided = (features & 256) !== 0;
	const sceneBGL = getSceneBindGroupLayout(engine);
	const bgls = bindings._shadowBGL ? [
		sceneBGL,
		bindings._meshBGL,
		bindings._shadowBGL
	] : [sceneBGL, bindings._meshBGL];
	// One shader module a stage a layout, for every pipeline made of it: a pipeline for another target (a cover map's,
	// a mask's, a reflection's) made both modules again from the same text.
	const vertModule = bindings._a2cVertModule ??= device.createShaderModule({ code: composed._vertexWGSL });
	const noColorOutput = (features2 & PBR2_NO_COLOR_OUTPUT) !== 0;
	const fragModule = !sig._colorFormat && !noColorOutput ? null : bindings._a2cFragModule ??= device.createShaderModule({ code: composed._fragmentWGSL });
	const fragTarget = noColorOutput ? null : {
		format: sig._colorFormat,
		writeMask: CW.ALL
	};
	if (hasAlpha && fragTarget) fragTarget.blend = {
		color: {
			srcFactor: "src-alpha",
			dstFactor: "one-minus-src-alpha",
			operation: "add"
		},
		alpha: {
			srcFactor: "one",
			dstFactor: "one",
			operation: "add"
		}
	};
	const descriptor = {
		layout: device.createPipelineLayout({ bindGroupLayouts: bgls }),
		vertex: {
			module: vertModule,
			entryPoint: "main",
			buffers: composed._vertexBufferLayouts
		},
		...fragModule ? { fragment: {
			module: fragModule,
			entryPoint: "main",
			targets: fragTarget ? [fragTarget] : []
		} } : {},
		...sig._depthStencilFormat ? { depthStencil: {
			format: sig._depthStencilFormat,
			depthCompare: sig._depthCompare ?? "greater-equal",
			depthWriteEnabled: noColorOutput || esmShadowOutput || !hasAlpha,
			..._stencilResolver && bindings._stencil && sig._depthStencilFormat.includes("stencil") ? bindings._stencil : {}
		} } : {},
		multisample: useAlphaToCoverage ? {
			count: sig._sampleCount,
			alphaToCoverageEnabled: true
		} : { count: sig._sampleCount },
		primitive: {
			cullMode: hasDoubleSided ? "none" : "back",
			...composed._prim,
			..._rightHanded && { frontFace: composed._prim?.frontFace === "cw" ? "ccw" : "cw" }
		}
	};
	if (later) {
		(bindings._pendingKeys ??= /* @__PURE__ */ new Set()).add(key);
		_beginPipelineWait();
		const settled = device.createRenderPipelineAsync(descriptor).then((ready) => {
			if (!bindings._pipelines.has(key)) bindings._pipelines.set(key, ready);
		}, () => {
			(bindings._syncKeys ??= /* @__PURE__ */ new Set()).add(key);
		}).then(() => {
			bindings._pendingKeys.delete(key);
			bindings._pendingWaits.delete(key);
			_endPipelineWait();
		});
		(bindings._pendingWaits ??= /* @__PURE__ */ new Map()).set(key, settled);
		_notePipelineWait(settled);
		return null;
	}
	const pipeline = device.createRenderPipeline(descriptor);
	bindings._pipelines.set(key, pipeline);
	return pipeline;
}
function createPbrMeshBindGroup(engine, bindings, composed, meshUBO, materialUBO, material, env, meshCtx, refractionTexture, lightingId, disposers) {
	const device = engine._device;
	const features = bindings._features;
	const features2 = bindings._features2;
	const meshFeatures = bindings._meshFeatures;
	const hasNormal = (features & 1) !== 0 && (meshFeatures & 1) !== 0;
	const hasCotangentNormal = (features & 1) !== 0 && (meshFeatures & 1) === 0;
	const hasAnyNormal = hasNormal || hasCotangentNormal;
	const hasEmissive = (features & 2) !== 0;
	const hasSpecGloss = (features & 128) !== 0;
	const esmShadowOutput = (features2 & PBR2_ESM_SHADOW_OUTPUT) !== 0;
	const entries = [];
	let b = 0;
	const addTex = (t) => {
		entries.push({
			binding: b++,
			resource: t.view
		});
		entries.push({
			binding: b++,
			resource: t.sampler
		});
	};
	const ctx = {
		_engine: engine,
		_features: features,
		_features2: features2,
		_meshFeatures: meshFeatures,
		_material: material,
		_mesh: meshCtx,
		_env: env ?? _pbrIblFallbackResolver?.(material) ?? null,
		_refractionTexture: refractionTexture
	};
	bindingContext?.(ctx, lightingId, disposers);
	const sortedExts = _getPbrExtsSorted();
	const fragIds = composed._fragmentKey ? composed._fragmentKey.split("|").filter((s) => s.length > 0) : [];
	entries.push({
		binding: b++,
		resource: { buffer: meshUBO }
	});
	entries.push({
		binding: b++,
		resource: { buffer: materialUBO }
	});
	for (const ext of sortedExts) if (ext.phase === "vertex" && ext.bind) b = ext.bind(ctx, entries, b);
	addTex(material.baseColorTexture ?? _pbrFallbackResolver?.(engine));
	if (hasAnyNormal) addTex(material.normalTexture);
	addTex(material.ormTexture ?? _pbrFallbackResolver?.(engine));
	if ((features2 & 2048) !== 0 && (meshFeatures & 128) !== 0 && material.occlusionTexture && material.occlusionTexCoord === 1) addTex(material.occlusionTexture);
	if (hasEmissive) addTex(material.emissiveTexture);
	if (hasSpecGloss) addTex(material.specGlossTexture);
	if (esmShadowOutput) entries.push({
		binding: b++,
		resource: { buffer: material._esmShadowParamsUBO }
	});
	const seenExts = [];
	for (const fid of fragIds) {
		const ext = sortedExts.find((e) => e.id === fid || fid.startsWith(e.id + "-"));
		if (!ext || ext.phase === "vertex" || !ext.bind || seenExts.includes(ext)) continue;
		seenExts.push(ext);
		b = ext.bind(ctx, entries, b);
	}
	return device.createBindGroup({
		layout: bindings._meshBGL,
		entries
	});
}
export { keepPbrPipelineCache, enableAsyncPbrPipelines, whenPbrPipelinesIdle, _createPbrBindingDisposers, _installPbrBindingContext, _installPbrFallbackResolver, _installPbrIblFallbackResolver, _installPbrStencilResolver, _pbrBindingIdentity, clearPbrPipelineCache, createPbrMeshBindGroup, getOrCreatePbrBindings, getOrCreatePbrPipeline, holdPbrPipelineCache };

//# sourceMappingURL=pbr-pipeline.js.map