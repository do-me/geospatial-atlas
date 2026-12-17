// Copyright (c) 2025 Apple Inc. Licensed under MIT License.

import type { Dataflow, DataflowNode } from "@embedding-atlas/utils";

import type { BindGroups } from "./bind_groups.js";
import type { DownsampleResources } from "./downsample.js";
import { beginLayerPass, layerTargets, type FramebufferTextures } from "./framebuffer.js";
import type { DataBuffers } from "./renderer.js";

/** Points are drawn in chunks of this many points (POINT_CHUNK in program.wgsl): an indexed draw of one chunk
 *  (4 vertices per point, so 16-bit indices), instanced over the chunks. 16383 keeps the indices below 0xffff, the
 *  primitive restart value. */
export const POINT_CHUNK = 16383;

/** Maximum points per command-buffer submit for large un-downsampled draws,
 *  scaled inversely with fragment area so huge datasets stay under Metal's
 *  per-command-buffer watchdog. */
export function pointDrawChunkSize(pointSize: number): number {
  if (!Number.isFinite(pointSize)) {
    throw new RangeError("GPU point size must be finite");
  }
  return Math.max(1, Math.floor(16_000_000 / Math.max(4, pointSize) ** 2));
}

/** The index buffer of a chunk of points: two triangles (0, 1, 2), (2, 1, 3) of the 4 vertices of each point (one per
 *  renderer, shared by the layers). */
export function makeChunkIndexBuffer(df: Dataflow, device: DataflowNode<GPUDevice>): DataflowNode<GPUBuffer> {
  return df.statefulDerive([device], (state: { buffer?: GPUBuffer; destroy?: () => void }, device: GPUDevice) => {
    if (state.buffer == null) {
      let indices = new Uint16Array(POINT_CHUNK * 6);
      for (let p = 0; p < POINT_CHUNK; p++) {
        let v = p * 4;
        indices.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], p * 6);
      }
      let buffer = device.createBuffer({
        size: indices.byteLength,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(buffer, 0, indices);
      state.buffer = buffer;
      state.destroy = () => buffer.destroy();
    }
    return state.buffer;
  });
}

/** A points pipeline: `points_vs` (all points) or `points_downsampled_vs` (the accepted points, with their indices in
 *  bind group 2). */
function makePointsPipeline(
  df: Dataflow,
  device: DataflowNode<GPUDevice>,
  module: DataflowNode<GPUShaderModule>,
  bindGroups: BindGroups,
  textures: FramebufferTextures,
  entryPoint: "points_vs" | "points_downsampled_vs",
  group2Layout: DataflowNode<GPUBindGroupLayout | null>,
): DataflowNode<GPURenderPipeline> {
  return df.derive([device, module, bindGroups.layouts, group2Layout], (device, module, layouts, group2Layout) =>
    device.createRenderPipeline({
      layout: device.createPipelineLayout({
        bindGroupLayouts: [layouts.group0, layouts.group1, ...(group2Layout != null ? [group2Layout] : [])],
      }),
      vertex: { entryPoint, module },
      fragment: { entryPoint: "points_fs", module, targets: layerTargets(textures) },
      primitive: { topology: "triangle-list" },
    }),
  );
}

export function makeDrawPointsCommand(
  df: Dataflow,
  device: DataflowNode<GPUDevice>,
  module: DataflowNode<GPUShaderModule>,
  bindGroups: BindGroups,
  dataBuffers: DataBuffers,
  textures: FramebufferTextures,
  indexBuffer: DataflowNode<GPUBuffer>,
): DataflowNode<
  (encoder: GPUCommandEncoder, pointSize: number, flushEncoder?: () => GPUCommandEncoder) => GPUCommandEncoder
> {
  const pipeline = makePointsPipeline(df, device, module, bindGroups, textures, "points_vs", df.value(null));
  return df.derive(
    [
      pipeline,
      bindGroups.group0,
      bindGroups.group1,
      dataBuffers.count,
      indexBuffer,
      textures.colorTexture,
      textures.alphaTexture,
    ],
    (pipeline, group0, group1, count, indexBuffer, colorTexture, alphaTexture) =>
      (encoder, pointSize, flushEncoder) => {
        const totalChunks = count > 0 ? Math.ceil(count / POINT_CHUNK) : 0;
        const maxChunksPerSubmit =
          flushEncoder != null && count > 4_000_000
            ? Math.max(1, Math.floor(pointDrawChunkSize(pointSize) / POINT_CHUNK))
            : totalChunks;

        if (totalChunks == 0 || totalChunks <= maxChunksPerSubmit) {
          let pass = beginLayerPass(encoder, textures, colorTexture, alphaTexture);
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, group0);
          pass.setBindGroup(1, group1);
          if (totalChunks > 0) {
            pass.setIndexBuffer(indexBuffer, "uint16");
            pass.drawIndexed(POINT_CHUNK * 6, totalChunks);
          }
          pass.end();
          return encoder;
        }

        for (let firstChunk = 0; firstChunk < totalChunks; firstChunk += maxChunksPerSubmit) {
          const chunkCount = Math.min(maxChunksPerSubmit, totalChunks - firstChunk);
          let pass = beginLayerPass(encoder, textures, colorTexture, alphaTexture);
          pass.setPipeline(pipeline);
          pass.setBindGroup(0, group0);
          pass.setBindGroup(1, group1);
          pass.setIndexBuffer(indexBuffer, "uint16");
          pass.drawIndexed(POINT_CHUNK * 6, chunkCount, 0, 0, firstChunk);
          pass.end();
          if (firstChunk + chunkCount < totalChunks) {
            encoder = flushEncoder!();
          }
        }
        return encoder;
      },
  );
}

/**
 * Draw the points accepted by downsampling: an indirect draw of the accepted point indices (see downsample.ts).
 * Pipeline layout: group 0 (uniforms), group 1 (data buffers), group 2 (the accepted point indices).
 */
export function makeDrawPointsDownsampledCommand(
  df: Dataflow,
  device: DataflowNode<GPUDevice>,
  module: DataflowNode<GPUShaderModule>,
  bindGroups: BindGroups,
  downsampleResources: DownsampleResources,
  textures: FramebufferTextures,
  indexBuffer: DataflowNode<GPUBuffer>,
): DataflowNode<(encoder: GPUCommandEncoder) => void> {
  const pipeline = makePointsPipeline(
    df,
    device,
    module,
    bindGroups,
    textures,
    "points_downsampled_vs",
    downsampleResources.vertexBindGroupLayout,
  );
  return df.derive(
    [
      pipeline,
      bindGroups.group0,
      bindGroups.group1,
      downsampleResources.vertexBindGroup,
      downsampleResources.countersBuffer,
      indexBuffer,
      textures.colorTexture,
      textures.alphaTexture,
    ],
    (pipeline, group0, group1, group2, indirectBuffer, indexBuffer, colorTexture, alphaTexture) => (encoder) => {
      let pass = beginLayerPass(encoder, textures, colorTexture, alphaTexture);
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group0);
      pass.setBindGroup(1, group1);
      pass.setBindGroup(2, group2);
      pass.setIndexBuffer(indexBuffer, "uint16");
      pass.drawIndexedIndirect(indirectBuffer, 0);
      pass.end();
    },
  );
}
