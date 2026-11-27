import "../../mesh-features.js";
// src/material/pbr/fragments/vat-fragment.ts
var STAGE_VERTEX = 1;
var VAT_HEAD = `struct vatUniforms{params:vec4<f32>,clock:vec4<f32>,}`;
var VAT_READ_MATRIX = `fn readMatrixFromVat(smp:texture_2d<f32>,index:f32,row:i32)->mat4x4<f32>{let o=i32(index)*4;let m0=textureLoad(smp,vec2<i32>(o+0,row),0);let m1=textureLoad(smp,vec2<i32>(o+1,row),0);let m2=textureLoad(smp,vec2<i32>(o+2,row),0);let m3=textureLoad(smp,vec2<i32>(o+3,row),0);return mat4x4f(m0,m1,m2,m3);}`;
var VAT_TAIL = `fn vatFrameRow(p:vec4<f32>,t:f32)->i32{let span=max(1.0,p.y-p.x+1.0);let raw=p.z+t*p.w;let wrapped=raw-floor(raw/span)*span;return i32(p.x+wrapped);}`;
/** The bone read of a table kept as its first three rows (`"rows"`): the fourth row of a bone's matrix is 0,0,0,1. */
var VAT_READ_ROWS = `fn readMatrixFromVat(smp:texture_2d<f32>,index:f32,row:i32)->mat4x4<f32>{let o=i32(index)*3;let r0=textureLoad(smp,vec2<i32>(o+0,row),0);let r1=textureLoad(smp,vec2<i32>(o+1,row),0);let r2=textureLoad(smp,vec2<i32>(o+2,row),0);return mat4x4f(vec4f(r0.x,r1.x,r2.x,0.0),vec4f(r0.y,r1.y,r2.y,0.0),vec4f(r0.z,r1.z,r2.z,0.0),vec4f(r0.w,r1.w,r2.w,1.0));}`;
/** The bone read of a table kept as a unit quaternion, a translation and one scale (`"rigid"`), rebuilt into the same matrix. */
var VAT_READ_RIGID = `fn readMatrixFromVat(smp:texture_2d<f32>,index:f32,row:i32)->mat4x4<f32>{let o=i32(index)*2;let q=textureLoad(smp,vec2<i32>(o+0,row),0);let ts=textureLoad(smp,vec2<i32>(o+1,row),0);let xx=q.x*q.x;let yy=q.y*q.y;let zz=q.z*q.z;let xy=q.x*q.y;let xz=q.x*q.z;let yz=q.y*q.z;let xw=q.x*q.w;let yw=q.y*q.w;let zw=q.z*q.w;let s=ts.w;return mat4x4f(vec4f((1.0-2.0*(yy+zz))*s,2.0*(xy+zw)*s,2.0*(xz-yw)*s,0.0),vec4f(2.0*(xy-zw)*s,(1.0-2.0*(xx+zz))*s,2.0*(yz+xw)*s,0.0),vec4f(2.0*(xz+yw)*s,2.0*(yz-xw)*s,(1.0-2.0*(xx+yy))*s,0.0),vec4f(ts.x,ts.y,ts.z,1.0));}`;
var VAT_HELPERS = VAT_HEAD + VAT_READ_MATRIX + VAT_TAIL;
/** The helpers of a table layout: the matrix's own are `VAT_HELPERS`, the others change only the one function that reads a bone. */
function vatHelpers(layout) {
	return layout === "rows" ? VAT_HEAD + VAT_READ_ROWS + VAT_TAIL : layout === "rigid" ? VAT_HEAD + VAT_READ_RIGID + VAT_TAIL : VAT_HELPERS;
}
/** WGSL summing the 4- (or 8-) bone skin matrix for one frame `row` into a new matrix var `dest`. */
function vatSkinSum(dest, row, has8Bones) {
	let s = `var ${dest}:mat4x4<f32> =readMatrixFromVat(vatSampler,f32(joints[0]),${row})*weights[0];${dest} = ${dest} +readMatrixFromVat(vatSampler,f32(joints[1]),${row})*weights[1];${dest} = ${dest} +readMatrixFromVat(vatSampler,f32(joints[2]),${row})*weights[2];${dest} = ${dest} +readMatrixFromVat(vatSampler,f32(joints[3]),${row})*weights[3];`;
	if (has8Bones) s = `${s} ${dest} = ${dest} +readMatrixFromVat(vatSampler,f32(joints1[0]),${row})*weights1[0];${dest} = ${dest} +readMatrixFromVat(vatSampler,f32(joints1[1]),${row})*weights1[1];${dest} = ${dest} +readMatrixFromVat(vatSampler,f32(joints1[2]),${row})*weights1[2];${dest} = ${dest} +readMatrixFromVat(vatSampler,f32(joints1[3]),${row})*weights1[3];`;
	return s;
}
var VAT_INSTANCE_PLACEMENT = `let vatInstWorld=mat4x4<f32>(world0,world1,world2,world3);finalWorld=vatInstWorld*mesh.world*influence;`;
function vatRegularInfluence(has8Bones) {
	return `let vatRow=vatFrameRow(vat.params,vat.clock.x);${vatSkinSum("influence", "vatRow", has8Bones)}`;
}
function vatInstancedInfluence(has8Bones, instanceIndex, storage = false) {
	return `${storage ? `let vatIdx= ${instanceIndex} *2u;let vatA=vatInstanceStorage[vatIdx];let vatB=vatInstanceStorage[vatIdx+1u];` : `let vatIdx=i32(${instanceIndex})*2;let vatA=textureLoad(vatInstanceTex,vec2<i32>(vatIdx,0),0);let vatB=textureLoad(vatInstanceTex,vec2<i32>(vatIdx+1,0),0);`} let rowA=vatFrameRow(vatA,vat.clock.x);let rowB=vatFrameRow(vec4f(vatB.x,vatB.y,vatA.z,vatB.w),vat.clock.x);${vatSkinSum("infA", "rowA", has8Bones)} ${vatSkinSum("infB", "rowB", has8Bones)} var influence:mat4x4f=infA*(1.0-vatB.z)+infB*vatB.z;`;
}
function makeVatSkinningCode(has8Bones, instanced) {
	if (!instanced) return `${vatRegularInfluence(has8Bones)} finalWorld=mesh.world*influence;`;
	return `${vatInstancedInfluence(has8Bones, "vatInstanceIndex")} ${VAT_INSTANCE_PLACEMENT}`;
}
/** @internal VAT-owned shader projection reused by the GPU picker so its mesh pass deforms the
*  exact same vertices, with the exact same transform order, as the visible material. */
function createVatPickProjectionWgsl(has8Bones, instanceStorage = false, layout) {
	return {
		helpers: vatHelpers(layout),
		regularBody: `${vatRegularInfluence(has8Bones)} let projectedTransform=mesh.world*influence;let projectedWorld=(projectedTransform*vec4f(position,1.0)).xyz;`,
		thinBody: `${vatInstancedInfluence(has8Bones, "instanceIndex", instanceStorage)} let projectedTransform=instanceWorld*tiMesh.world*influence;let projectedWorld=(projectedTransform*vec4f(position,1.0)).xyz;`
	};
}
/**
* Create a VAT fragment.
* @param has8Bones - Whether to use 8-bone skinning (joints1/weights1).
* @param instanced - Whether the mesh is thin-instanced; if so each instance reads its own frame(s) from
*                    instanceTexture by instance_index (always the dual-clip path, single-clip = blend 0).
*/
function createVatFragment(has8Bones, instanced, layout) {
	return {
		_id: "vat",
		_dependencies: instanced ? ["thin-instance"] : void 0,
		_vertexAttributes: [
			{
				_name: "joints",
				_type: "vec4<u32>",
				_gpuFormat: "uint32x4",
				_arrayStride: 16
			},
			{
				_name: "weights",
				_type: "vec4<f32>",
				_gpuFormat: "float32x4",
				_arrayStride: 16
			},
			...has8Bones ? [{
				_name: "joints1",
				_type: "vec4<u32>",
				_gpuFormat: "uint32x4",
				_arrayStride: 16
			}, {
				_name: "weights1",
				_type: "vec4<f32>",
				_gpuFormat: "float32x4",
				_arrayStride: 16
			}] : []
		],
		_vertexBindings: [
			{
				_name: "vatSampler",
				_type: {
					_kind: "texture",
					_textureType: "texture_2d<f32>",
					_sampleType: "unfilterable-float"
				},
				_visibility: STAGE_VERTEX
			},
			{
				_name: "vat",
				_type: { _kind: "uniform-buffer" },
				_visibility: STAGE_VERTEX
			},
			...instanced ? [{
				_name: "vatInstanceTex",
				_type: {
					_kind: "texture",
					_textureType: "texture_2d<f32>",
					_sampleType: "unfilterable-float"
				},
				_visibility: STAGE_VERTEX
			}] : []
		],
		_vertexBuiltins: instanced ? [{
			_name: "vatInstanceIndex",
			_builtin: "instance_index",
			_type: "u32"
		}] : void 0,
		_vertexHelperFunctions: vatHelpers(layout),
		_vertexSlots: { VW: makeVatSkinningCode(has8Bones, instanced) }
	};
}
var pbrExt = {
	id: "vat",
	phase: "vertex",
	frag(ctx) {
		if (!(ctx._meshFeatures & 512)) return null;
		return createVatFragment((ctx._meshFeatures & 4) !== 0, (ctx._meshFeatures & 16) !== 0, ctx._meshFeatures & 1 << 26 ? "rows" : ctx._meshFeatures & 1 << 27 ? "rigid" : void 0);
	},
	bind(ctx, entries, b) {
		const mesh = ctx._mesh;
		if (!(ctx._meshFeatures & 512) || !mesh?.vat) return b;
		entries.push({
			binding: b++,
			resource: mesh.vat.texture.createView()
		});
		entries.push({
			binding: b++,
			resource: { buffer: mesh.vat.settingsBuffer }
		});
		if (ctx._meshFeatures & 16 && mesh.vat.instanceTexture) entries.push({
			binding: b++,
			resource: mesh.vat.instanceTexture.createView()
		});
		return b;
	}
};
export { createVatFragment, createVatPickProjectionWgsl, pbrExt };

//# sourceMappingURL=vat-fragment.js.map