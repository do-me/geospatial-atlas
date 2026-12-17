// Copyright (c) 2025 Apple Inc. Licensed under MIT License.

import { tableToIPC, tableFromArrays } from "@uwdata/flechette";
import { decodeIPC } from "@uwdata/mosaic-core";
import { afterEach, describe, expect, test, vi } from "vitest";

import { streamingRestConnector } from "../src/lib/streaming_rest_connector.js";
import { MAX_MERCATOR_LAT, projectLatArray, Viewport } from "../src/lib/viewport_utils.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("GIS Viewport Mercator projection", () => {
  test("projectLat and unprojectLat round-trip and clamp polar latitudes", () => {
    for (const lat of [-60, -23.5, 0, 37.7749, 52.52, 70]) {
      const projected = Viewport.projectLat(lat);
      expect(Viewport.unprojectLat(projected)).toBeCloseTo(lat, 5);
    }
    expect(Viewport.projectLat(90)).toBeCloseTo(Viewport.projectLat(MAX_MERCATOR_LAT), 5);
    expect(Viewport.projectLat(-90)).toBeCloseTo(Viewport.projectLat(-MAX_MERCATOR_LAT), 5);
    expect(Number.isFinite(Viewport.projectLat(90))).toBe(true);
    expect(Number.isFinite(Viewport.projectLat(-90))).toBe(true);
  });

  test("projectLatArray projects, clamps poles, and memoizes by array identity", () => {
    const input = new Float32Array([-90, 0, 45, 90]);
    const out1 = projectLatArray(input);
    const out2 = projectLatArray(input);
    expect(out2).toBe(out1);
    expect(out1[0]).toBeCloseTo(Viewport.projectLat(-MAX_MERCATOR_LAT), 4);
    expect(out1[1]).toBeCloseTo(0, 5);
    expect(out1[2]).toBeCloseTo(Viewport.projectLat(45), 4);
    expect(out1[3]).toBeCloseTo(Viewport.projectLat(MAX_MERCATOR_LAT), 4);
  });

  test("pixelLocation and coordinateAtPixel round-trip in GIS mode", () => {
    const vp = new Viewport({ x: 10, y: Viewport.projectLat(48), scale: 0.05 }, 800, 600, true);
    const px = vp.pixelLocation(13.405, 52.52);
    const back = vp.coordinateAtPixel(px.x, px.y);
    expect(back.x).toBeCloseTo(13.405, 4);
    expect(back.y).toBeCloseTo(52.52, 4);
  });
});

describe("streamingRestConnector", () => {
  test("returns ArrowIPCBytes (Uint8Array[]) decodable by mosaic-core decodeIPC", async () => {
    const ipcBytes = tableToIPC(
      tableFromArrays({ id: new Int32Array([1, 2, 3]), val: new Float32Array([10, 20, 30]) }),
    );
    expect(ipcBytes).toBeInstanceOf(Uint8Array);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Split across arbitrary chunk boundaries to exercise ChunkQueue framing.
        const mid = Math.floor(ipcBytes!.length / 2);
        controller.enqueue(ipcBytes!.subarray(0, mid));
        controller.enqueue(ipcBytes!.subarray(mid));
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: { "Content-Length": String(ipcBytes!.length) },
        }),
      ),
    );

    const connector = streamingRestConnector({ uri: "http://127.0.0.1:5088/data/query" });
    const result = await connector.query({ type: "arrow", sql: "SELECT 1" });
    expect(Array.isArray(result)).toBe(true);
    const decoded = decodeIPC(result);
    expect(Array.from(decoded.getChild("id")!.toArray())).toEqual([1, 2, 3]);
    expect(Array.from(decoded.getChild("val")!.toArray())).toEqual([10, 20, 30]);
  });
});
