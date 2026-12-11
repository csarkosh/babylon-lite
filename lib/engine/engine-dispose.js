import { stopEngine } from "./engine.js";
import { disposeGpuResourceRetirements } from "./gpu-resource-retirement.js";
// src/engine/engine-dispose.ts
/** Release all engine-owned GPU resources (device + every attached surface's swapchain
*  context). Rendering contexts own their own GPU resources (frame graphs, render
*  targets) and dispose them separately.
*  dayhike: with `keepDevice`, everything but the device: it is not destroyed, the engine's error and loss listeners
*  leave it, and its claim is cleared, so `createEngine(canvas, { device: engine.device })` accepts it again. */
function disposeEngine(engine, options) {
	const keepDevice = !!options?.keepDevice;
	disposeGpuResourceRetirements(engine);
	stopEngine(engine);
	const surfaces = engine._surfaces;
	for (const surface of surfaces) {
		surface._renderingContexts.length = 0;
		surface._ro?.disconnect();
		surface._context.unconfigure();
	}
	surfaces.length = 0;
	try {
		engine._disposeManagedResources?.();
		engine._disposeStorageBuffers?.();
	} finally {
		if (keepDevice) releaseDevice(engine);
		else engine._device.destroy();
	}
}
// dayhike: the device outlives this engine, so nothing of the engine may stay on it: the uncaptured-error listener is
// removed, the loss callbacks and device-lost recovery stop watching it, and the claim is cleared.
function releaseDevice(engine) {
	const events = engine._gpuEvents;
	if (events?._device) {
		events._device.removeEventListener("uncapturederror", events._onError);
		events._device = null;
	}
	const recovery = engine._deviceLostRecovery;
	if (recovery) recovery._armedDevice = null;
	if (engine.device) engine.device._claimed = false;
}
export { disposeEngine };

//# sourceMappingURL=engine-dispose.js.map
