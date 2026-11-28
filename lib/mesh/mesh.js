import { BU } from "../engine/gpu-flags.js";
import { createMappedBuffer } from "../resource/mapped-buffer.js";
import { eulerXYZToQuatTuple } from "../math/quat-euler.js";
import { initSceneNodeTransform } from "../scene/scene-node.js";
import { ThrowLiteError } from "../lite-error.js";
// src/mesh/mesh.ts
/** High-level Mesh — position/rotation/scaling + material + GPU geometry.
*  Plain data (no scene reference). The scene collects meshes via addToScene(). */
/** Wire ObservableVec3/ObservableQuat TRS and children onto a partially-built mesh object.
*  Used by all mesh creation paths (factories, loaders). */
function initMeshTransform(partialMesh, px = 0, py = 0, pz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
	const [iqx, iqy, iqz, iqw] = eulerXYZToQuatTuple(rx, ry, rz);
	const mesh = initSceneNodeTransform({
		children: [],
		...partialMesh
	}, px, py, pz, iqx, iqy, iqz, iqw, sx, sy, sz);
	Object.defineProperties(mesh, {
		worldMatrix: { enumerable: false },
		worldMatrixVersion: { enumerable: false }
	});
	return mesh;
}
/** The vertex formats a normal or a colour stream may be held in, with the typed array that carries each and the
*  bytes a vertex takes. A stream in one of these is tight (one vertex, one record), in its own buffer. */
var _PACKED = {
	snorm8x4: [Int8Array, 4],
	snorm16x4: [Int16Array, 8],
	float16x4: [Uint16Array, 8]
};
/** Check a stream's format and array against the mesh's vertex count and describe it for the layout. */
function _packedStream(stream, format, array, vertexCount) {
	const spec = format === "snorm8x4" || format === "snorm16x4" ? stream === "normal" ? _PACKED[format] : void 0 : stream === "color" && format === "float16x4" ? _PACKED[format] : void 0;
	if (!spec) ThrowLiteError(1285, stream, format);
	if (!(array instanceof spec[0]) || array.length !== vertexCount * 4) ThrowLiteError(1286, stream, format, vertexCount * 4);
	return {
		_stride: spec[1],
		_offset: 0,
		_format: format
	};
}
/** Upload typed arrays to GPU buffers and return a MeshGPU handle.
*  `formats` may hold a smaller format for the normal stream (`snorm8x4` with an Int8Array of four a vertex, `snorm16x4`
*  with an Int16Array of four a vertex) and for the colour stream (`float16x4` with a Uint16Array of the half-float bits,
*  four a vertex): the mesh then carries a per-stream layout with the format and its tight stride. A Uint16Array of
*  indices makes a 16-bit index buffer. Without `formats` and with a Uint32Array of indices this is what it always was. */
function uploadMeshToGPU(engine, positions, normals, indices, uvs, uvs2, tangents, colors, formats) {
	const device = engine._device;
	let layout;
	if (formats && (formats.normalFormat || formats.colorFormat)) {
		const vertexCount = positions.length / 3;
		layout = Object.create(null);
		if (formats.normalFormat) layout.normal = _packedStream("normal", formats.normalFormat, normals, vertexCount);
		if (formats.colorFormat) {
			if (!colors || colors.length === 0) ThrowLiteError(1287);
			layout.color = _packedStream("color", formats.colorFormat, colors, vertexCount);
		}
	}
	const positionBuffer = createMappedBuffer(engine, positions, BU.VERTEX);
	const normalBuffer = createMappedBuffer(engine, normals, BU.VERTEX);
	const indexBuffer = createMappedBuffer(engine, indices, BU.INDEX);
	let uvBuffer;
	if (uvs && uvs.length > 0) uvBuffer = createMappedBuffer(engine, uvs, BU.VERTEX);
	else {
		uvBuffer = device.createBuffer({
			size: positions.length / 3 * 8,
			usage: BU.VERTEX,
			mappedAtCreation: true
		});
		uvBuffer.unmap();
	}
	let uv2Buffer = null;
	if (uvs2 && uvs2.length > 0) uv2Buffer = createMappedBuffer(engine, uvs2, BU.VERTEX);
	const tangentBuffer = tangents && tangents.length > 0 ? createMappedBuffer(engine, tangents, BU.VERTEX) : null;
	const colorBuffer = colors && colors.length > 0 ? createMappedBuffer(engine, colors, BU.VERTEX) : null;
	return {
		positionBuffer,
		normalBuffer,
		uvBuffer,
		uv2Buffer,
		tangentBuffer,
		colorBuffer,
		hasUv: !!uvs && uvs.length > 0,
		hasUv2: !!uvs2 && uvs2.length > 0,
		hasTangent: !!tangents && tangents.length > 0,
		hasColor: !!colors && colors.length > 0,
		indexBuffer,
		indexCount: indices.length,
		indexFormat: indices instanceof Uint16Array ? "uint16" : "uint32",
		...layout && {
			_vbLayout: layout,
			_vbKey: `pk${layout.normal?._format ?? "-"}.${layout.color?._format ?? "-"}`,
			_packed: true
		}
	};
}
export { initMeshTransform, uploadMeshToGPU };

//# sourceMappingURL=mesh.js.map