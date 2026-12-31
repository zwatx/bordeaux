import { createHash } from "node:crypto";
import { rotateBlueOriginPoint } from "../src/core/math/fieldBounds";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BinaryWriter, crc32, encodeBinaryEnvelope } from "../src/core/export/binaryCodec";
import { buildRobotBinary, encodeBdxArgument } from "../src/core/export/robotBinary";
import { bdxBindingsFromCatalog } from "../src/electron/bdxBindings";
import { binaryWriterFixture } from "./fixtures/binaryWriterFixture";
import { buildWaypoints } from "../src/core/project/defaults";
import { buildCanonicalPathState } from "../src/core/planners/pathState";
import * as pathState from "../src/core/planners/pathState";
import * as trajectory from "../src/core/export/robotTrajectory";
import * as moduleForces from "../src/core/export/moduleForces";
import * as robotSamples from "../src/core/export/robotSamples";
import { densifyRobotSamples } from "../src/core/export/robotSamples";
import { canonicalPlanningInput } from "../src/core/planners/index";
import { validateOptimizedTrajectory } from "../src/core/planners/trajectoryValidation";
import { createDemoProject } from "../src/core/project/defaults";
import { robotSchemaValueError, validateProjectRobotInvocations } from "../src/core/robotCommands";

const build = (fixture = binaryWriterFixture()) => buildRobotBinary(fixture.project, { kind: "path", id: fixture.path.id }, fixture.bindings);

// Independent cursor checks the published fixed order, sizes, values, and exact consumption.
function inspect(bytes: Uint8Array) {
  const b = Buffer.from(bytes); let offset = 32;
  const u32 = () => { const n = b.readUInt32BE(offset); offset += 4; return n; };
  const u16 = () => { const n = b.readUInt16BE(offset); offset += 2; return n; };
  const dbl = () => { const n = b.readDoubleBE(offset); offset += 8; return n; };
  const text = () => { const length = u32(); const value = b.subarray(offset, offset + length).toString("utf8"); offset += length; return value; };
  const metadataLength = u32(), metadataEnd = offset + metadataLength;
  const strings = Array.from({ length: 8 }, text); expect(u16()).toBe(0); expect(u16()).toBe(0);
  const totals = Array.from({ length: 5 }, dbl); expect(offset).toBe(metadataEnd);
  const samples = Array.from({ length: u32() }, () => Array.from({ length: b.readUInt16BE(10) === 0 ? 11 : 15 }, dbl));
  const follow = Array.from({ length: u32() }, () => [u32(), u32(), u32(), u16(), u16()]);
  const events = Array.from({ length: u32() }, () => {
    const end = u32() + offset, ids = Array.from({ length: 4 }, text), schedule = Array.from({ length: 4 }, dbl);
    const trigger = b[offset++], cancel = b[offset++]; expect(u16()).toBe(0);
    const args = Array.from({ length: u32() }, () => {
      const key = text(), tag = u16(); expect(u16()).toBe(0); const size = u32(); const raw = b.subarray(offset, offset + size); offset += size; return { key, tag, raw };
    }); expect(offset).toBe(end); return { ids, schedule, trigger, cancel, args };
  }); expect(offset).toBe(b.length); return { strings, totals, samples, follow, events };
}

describe("direct VI binary path", () => {
  it("writes the BE header, exact payload length and published CRC vector", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    const bytes = Buffer.from(encodeBinaryEnvelope(Buffer.from([1, 2, 3])));
    expect(bytes.subarray(0, 8).toString()).toBe("BDXLV1\r\n"); expect(bytes.readUInt16BE(8)).toBe(1);
    expect(bytes.readUInt16BE(10)).toBe(1); expect(bytes.readUInt32BE(12)).toBe(32); expect(bytes.readUInt32BE(16)).toBe(3);
    expect(bytes.readUInt32BE(20)).toBe(crc32(bytes.subarray(32))); expect(bytes.subarray(24, 32)).toEqual(Buffer.alloc(8));
    expect(() => new BinaryWriter(2).bytes(Buffer.alloc(3))).toThrow(/exceeds/);
  });
  it("exports an unlinked eventless selected path without runtime profiles or an NI catalog", () => {
    const fixture = binaryWriterFixture(false, false); fixture.bindings = bdxBindingsFromCatalog(null);
    fixture.project.paths.push({ ...fixture.path, id: "unrelated", waypoints: [] });
    const built = build(fixture), decoded = inspect(built.bytes);
    expect(decoded.strings.slice(6)).toEqual(["", ""]); expect(decoded.events).toHaveLength(0);
    expect(built.document.paths).toHaveLength(1); expect(built.document.routine).toBeNull(); expect(built).not.toHaveProperty("runtimeReady");
    expect(build(fixture).bytes).toEqual(built.bytes);
  });
  it("preserves full samples, separate canonical travel direction, follow sections, schedules and raw NI argument widths", () => {
    const fixture = binaryWriterFixture(true), built = build(fixture), decoded = inspect(built.bytes), path = built.document.paths[0];
    expect(decoded.strings[0]).toBe(fixture.path.id); expect(decoded.strings[6]).toBe("bordeaux-dynamic-wrappers/1");
    expect(decoded.strings[7]).toBe(fixture.bindings.catalog.catalogHash);
    const bytes = Buffer.from(built.bytes);
    expect(bytes.readUInt32BE(16)).toBe(bytes.length - 32);
    expect(bytes.readUInt32BE(20)).toBe(crc32(bytes.subarray(32)));
    const tangents = built.travelHeadings;
    expect(decoded.samples).toEqual(path.samples.map((s, i) => [s.t, s.s, s.f, s.x, s.y, s.headingRad, tangents[i], s.velocityMps, s.accelerationMps2, s.angularVelocityRadps, s.curvatureInvM, ...built.moduleForcesN[i]]));
    expect(built.moduleForcesN.some(forces => forces.some(force => force > 0))).toBe(true);
    expect(built.moduleForcesN.some(forces => forces.some(force => force < 0))).toBe(true);
    expect(decoded.follow).toEqual(path.followSections.map((s) => [s.segmentIndex, s.startSample, s.endSample, s.mode === "time" ? 0 : 1, 0]));
    expect(decoded.events[1].schedule).toEqual([path.events[1].timeS, 0.6, 0.2, -1]); expect(decoded.events[1].trigger).toBe(0);
    expect(decoded.events.map(event => [event.ids[2], event.ids[3], event.cancel])).toEqual([["TestOnly.vi", "", 0], ["TestOnly.vi", "", 0]]);
    expect(decoded.events[0].args.map((a) => a.tag)).toEqual([1, 11, 6, 8, 14, 12]);
    expect(decoded.events[0].args[3].raw.readBigInt64BE()).toBe(9007199254740993n); expect(decoded.events[0].args[4].raw.readUInt16BE()).toBe(1);
    expect(decoded.events[0].args[5].raw.toString()).toBe("Café 🤖");
  });
  it("preserves equal-due authored order and permits the default sequential marker group", () => {
    const f = binaryWriterFixture(); f.path.markers[0].id = "z-first"; f.path.markers[1].id = "a-second";
    f.path.markers[1].f = f.path.markers[0].f;
    expect(inspect(build(f).bytes).events.map((event) => event.ids[0])).toEqual(["z-first", "a-second"]);
    f.path.markers[0].group = "parallel"; expect(() => build(f)).toThrow(/parallel groups/);
  });
  it("densifies exports while retaining every source knot, travel direction, event and follow boundary", () => {
    const f = binaryWriterFixture(true);
    f.path.waypoints[1].stop = true;
    f.path.waypoints[1].wait = 0.13;
    f.path.waypoints[2].stop = true;
    f.path.waypoints[2].wait = 0.17;
    const original = trajectory.buildRobotTrajectory(f.project, f.bindings.catalog).document.paths[0];
    const headings = buildCanonicalPathState(f.path, original.samples).points.map(point => point.tangentRad);
    const built = build(f), result = built.document.paths[0], decoded = inspect(built.bytes);
    const indices: number[] = [];
    let cursor = 0;
    for (const source of original.samples) {
      while (result.samples[cursor].t !== source.t) cursor += 1;
      expect(result.samples[cursor]).toEqual({ ...source, i: cursor });
      expect(decoded.samples[cursor][6]).toBe(headings[source.i]);
      indices.push(cursor++);
    }
    expect(result.followSections).toEqual(original.followSections.map(section => ({ ...section,
      startSample: indices[section.startSample], endSample: indices[section.endSample],
    })));
    expect(result.events).toEqual(original.events);
    expect(result.totalTimeS).toBe(original.totalTimeS);
    expect(result.totalDistanceM).toBe(original.totalDistanceM);
    expect(result.samples.at(-1)!.t).toBe(original.totalTimeS);
    expect((result.samples.length - 1) * 0.02).toBeGreaterThanOrEqual(result.totalTimeS);
    result.samples.slice(1).forEach((row, index) => expect(row.t - result.samples[index].t).toBeLessThanOrEqual(0.020000001));
  });
  it("exports authored position following with unchanged samples, events and wire layout", () => {
    const f = binaryWriterFixture(), timed = build(f), timedWire = inspect(timed.bytes);
    f.path.followMode = "position";
    const original = structuredClone(f.project), positioned = build(f), wire = inspect(positioned.bytes);
    expect(f.project).toEqual(original);
    expect(positioned.document.paths[0].followSections.map(section => section.mode)).toEqual(["position"]);
    expect(wire.samples).toEqual(timedWire.samples);
    expect(wire.events).toEqual(timedWire.events);
    expect(wire.strings).toEqual(timedWire.strings);
    expect(wire.totals).toEqual(timedWire.totals);
    expect(wire.follow).toEqual(timedWire.follow.map(section => [...section.slice(0, 3), 1, 0]));
    const expected = Buffer.from(timed.bytes), actual = Buffer.from(positioned.bytes);
    // Only the already-defined mode field and payload CRC change.
    const followOffset = 32 + 4 + expected.readUInt32BE(32) + 4 + wire.samples.length * 120 + 4;
    expected.writeUInt16BE(1, followOffset + 12);
    expected.writeUInt32BE(crc32(expected.subarray(32)), 20);
    expect(actual).toEqual(expected);
  });
  it("retains per-segment overrides and timed departure/arrival waits around position sections", () => {
    const f = binaryWriterFixture(false, false);
    f.path.followMode = "position";
    f.path.waypoints = buildWaypoints([
      { x: 2, y: 2, segType: "line", segmentFollowMode: "time", stop: true, wait: .1 },
      { x: 4, y: 2, segType: "line", stop: true, wait: .2 },
      { x: 6, y: 2, stop: true, wait: .3 },
    ]);
    const built = build(f), path = built.document.paths[0], wire = inspect(built.bytes);
    expect(path.followSections.map(section => section.mode)).toEqual(["time", "time", "time", "position", "time"]);
    expect(wire.follow).toEqual(path.followSections.map(section => [section.segmentIndex, section.startSample, section.endSample, section.mode === "time" ? 0 : 1, 0]));
    expect(wire.follow[0][1]).toBe(0);
    wire.follow.slice(1).forEach((section, index) => expect(section[1]).toBe(wire.follow[index][2]));
    expect(wire.follow.at(-1)![2]).toBe(wire.samples.length - 1);
    for (const section of path.followSections.filter(section => section.mode === "time" && section.startSample !== section.endSample)) {
      expect(path.samples[section.endSample].t).toBeGreaterThan(path.samples[section.startSample].t);
    }
  });
  it("rejects stationary position segments while retaining explicit time segments", () => {
    const f = binaryWriterFixture(false, false);
    f.path.followMode = "position";
    f.path.waypoints = buildWaypoints([{ x: 2, y: 2, segType: "line" }, { x: 2, y: 2 }]);
    expect(() => build(f)).toThrow(/position-follow segment 1.*use Time for stationary segments/);
    f.path.waypoints[0].segmentFollowMode = "time";
    expect(build(f).document.paths[0].totalTimeS).toBe(0);
  });
  it.each(["pose", "distance"])("rejects a position section with a nonprogressing %s edge", field => {
    const f = binaryWriterFixture(false, false);
    f.path.followMode = "position";
    const built = trajectory.buildRobotTrajectory(f.project, f.bindings.catalog);
    const samples = built.document.paths[0].samples;
    if (field === "pose") { samples[1].x = samples[0].x; samples[1].y = samples[0].y; }
    else samples[1].s = samples[0].s;
    const spy = vi.spyOn(trajectory, "buildRobotTrajectory").mockReturnValue(built);
    try { expect(() => build(f)).toThrow(/position-follow segment 1.*strictly increasing distance and nonzero finite XY edges/); }
    finally { spy.mockRestore(); }
  });
  it("requires saved NI evidence for commands and fails explicitly for unsupported compound arguments", () => {
    const f = binaryWriterFixture(); delete f.bindings.parameterTypes["fixture.command"];
    expect(() => build(f)).toThrow(/saved NI parameter type evidence/);
    for (const niType of ["Array", "Cluster", "Variant"]) expect(() => encodeBdxArgument({ niType }, {})).toThrow(/not supported/);
  });
  it.each(["Commands/Newly discovered command.vi", "C:\\Robot\\Commands\\Newly discovered command.vi"])("resolves a hashed GUI ID using inspected filename %s without changing the project", file => {
    const f = binaryWriterFixture();
    const command = f.bindings.catalog.commands[0];
    command.id = "labview.legacy.0123456789abcdef01234567";
    command.labviewConnector!.file = file;
    command.label = "Command label is not its filename";
    command.member = "NotTheInspectedFile.vi";
    f.bindings = bdxBindingsFromCatalog(f.bindings.catalog);
    f.path.markers = [f.path.markers[0]];
    f.path.markers[0].name = "Marker label is also different";
    f.path.markers[0].invocation!.commandId = command.id;
    f.path.markers[0].schedule!.conditionId = "";
    const before = structuredClone(f.project), built = build(f), decoded = inspect(built.bytes);
    expect(decoded.events).toHaveLength(1);
    expect(decoded.events[0].ids).toEqual([f.path.markers[0].id, "Marker label is also different", "Newly discovered command.vi", ""]);
    expect(built.document.paths[0].events[0].commandId).toBe(command.id);
    expect(f.project).toEqual(before);
  });
  it("emits no events for a markerless path even with inspected commands", () => {
    const f = binaryWriterFixture(false, false), decoded = inspect(build(f).bytes);
    expect(f.bindings.catalog.commands.length).toBeGreaterThan(0);
    expect(decoded.events).toEqual([]);
    expect(decoded.strings.slice(6)).toEqual(["", ""]);
  });
  it("materializes saved optional defaults, preserves overrides and rejects missing required arguments", () => {
    const f = binaryWriterFixture(), command = f.bindings.catalog.commands[0];
    const defaults = { enabled: false, power: -0.375, count: -7, sequence: "-9007199254740993", mode: "Idle", label: "saved default" };
    for (const parameter of command.parameters) parameter.defaultValue = defaults[parameter.name as keyof typeof defaults];
    f.path.markers[0].invocation!.arguments = { power: -1.25 };
    f.bindings = bdxBindingsFromCatalog(f.bindings.catalog);
    // Exercise SGL through the event writer as well as the primitive encoder.
    f.bindings.parameterTypes[command.id].power.niType = "SGL";
    const event = inspect(build(f).bytes).events[0];
    expect(event.args.map(a => [a.key, a.tag, a.raw.toString("hex")])).toEqual([
      ["enabled", 1, "00"], ["power", 10, "bfa00000"], ["count", 6, "fffffff9"],
      ["sequence", 8, "ffdfffffffffffff"], ["mode", 14, "0000"], ["label", 12, Buffer.from(defaults.label).toString("hex")],
    ]);
    delete command.parameters.find(p => p.name === "count")!.defaultValue;
    expect(() => build(f)).toThrow(/count is required/);
  });
  it("retains repeated and endpoint event IDs, timing, repeat bounds and cancellation settings", () => {
    const f = binaryWriterFixture();
    f.path.markers[0].f = 0;
    f.path.markers[0].schedule = { trigger: "time", repeatEveryS: 0.125, endTimeS: 0.5 };
    f.path.markers[1].f = 1;
    const built = build(f), events = inspect(built.bytes).events;
    expect(events.map(e => e.ids[0])).toEqual(f.path.markers.map(m => m.id));
    expect(events[0].schedule).toEqual([0, 0, 0.125, 0.5]);
    expect(events[1].schedule).toEqual([built.document.paths[0].totalTimeS, 1, 0.2, -1]);
    expect(events.map(e => [e.trigger, e.cancel])).toEqual([[0, 0], [0, 0]]);
  });
  it("rejects missing, duplicate and colliding inspected command identities", () => {
    const missing = binaryWriterFixture(); missing.bindings.catalog.commands = [];
    expect(() => build(missing)).toThrow(/fixture.command.*missing.*linked LabVIEW/);
    const unlinked = binaryWriterFixture(); unlinked.bindings.catalog.commands = []; unlinked.bindings.catalog.projectName = "";
    expect(() => build(unlinked)).toThrow(/fixture.command can't be built because no LabVIEW commands are available\. Link the robot's LabVIEW project in the desktop app\.$/);
    unlinked.bindings.unavailable = "Push from the desktop app again.";
    expect(() => build(unlinked)).toThrow(/no LabVIEW commands are available\. Push from the desktop app again\.$/);
    const duplicate = binaryWriterFixture(); duplicate.bindings.catalog.commands.push(structuredClone(duplicate.bindings.catalog.commands[0]));
    expect(() => build(duplicate)).toThrow(/fixture.command.*ambiguous/);
    const collision = binaryWriterFixture(), other = structuredClone(collision.bindings.catalog.commands[0]);
    other.id = "another.command"; other.labviewConnector!.file = "Other/testonly.vi";
    collision.bindings.catalog.commands.push(other);
    expect(() => build(collision)).toThrow(/ambiguous runtime VI basename TestOnly.vi/);
    for (const file of ["", "Commands/", "NotAVI.txt"]) {
      const f = binaryWriterFixture(); f.bindings.catalog.commands[0].labviewConnector!.file = file;
      expect(() => build(f)).toThrow(/no inspected original VI filename/);
    }
    const uninspected = binaryWriterFixture(); delete uninspected.bindings.catalog.commands[0].labviewConnector;
    expect(() => build(uninspected)).toThrow(/no inspected original VI filename/);
  });
  it("rejects unsupported robot settings and compound parameters at export", () => {
    const condition = binaryWriterFixture(); condition.path.markers[0].schedule!.conditionId = "fixture.ready";
    expect(() => build(condition)).toThrow(/conditional markers are not supported/);
    const position = binaryWriterFixture(); position.path.markers[0].schedule!.trigger = "position";
    expect(() => build(position)).toThrow(/only time-triggered/);
    const cancel = binaryWriterFixture(); cancel.path.markers[0].invocation!.cancelOnPathEnd = true;
    expect(() => build(cancel)).toThrow(/CancelOnPathEnd must be false/);
    for (const niType of ["Array", "Cluster"]) {
      const f = binaryWriterFixture(); f.bindings.parameterTypes["fixture.command"].power.niType = niType;
      expect(() => build(f)).toThrow(new RegExp(`NI ${niType} arguments are not supported`));
    }
  });
  it("encodes every primitive NI representation exactly and rejects overflow/lossy integers", () => {
    const cases: Array<[string, unknown, string]> = [["I8", -128, "80"], ["U8", 255, "ff"], ["I16", -32768, "8000"], ["U16", 65535, "ffff"], ["I32", -2147483648, "80000000"], ["U32", "4294967295", "ffffffff"], ["I64", "-9223372036854775808", "8000000000000000"], ["U64", "18446744073709551615", "ffffffffffffffff"], ["SGL", 1.5, "3fc00000"], ["DBL", -0, "8000000000000000"], ["Boolean", false, "00"], ["String", "a\0b", "610062"]];
    for (const [niType, value, hex] of cases) expect(Buffer.from(encodeBdxArgument({ niType }, value).bytes).toString("hex")).toBe(hex);
    expect(Buffer.from(encodeBdxArgument({ niType: "DBL" }, 1e20).bytes).readDoubleBE()).toBe(1e20);
    for (const [niType, value] of [["U16", 65536], ["U64", 9007199254740993], ["I64", "9223372036854775808"], ["SGL", 1e100], ["DBL", NaN], ["String", "\ud800"]] as const) expect(() => encodeBdxArgument({ niType }, value)).toThrow();
    for (const [niType, tag, width] of [["EB", 13, 1], ["EW", 14, 2], ["EL", 15, 4]] as const) { const a = encodeBdxArgument({ niType, choices: ["Off", "On"] }, "On"); expect(a.tag).toBe(tag); expect(a.bytes.length).toBe(width); }
  });
  it.each(["+42", "0042", "-0042", "+009007199254740993", "-009223372036854775808"])("exports the exact editor-accepted I64 spelling %s", value => {
    const fixture = binaryWriterFixture();
    fixture.path.markers[0].invocation!.arguments.sequence = value;
    const schema = fixture.bindings.catalog.commands[0].parameters.find(parameter => parameter.name === "sequence")!.schema;
    expect(robotSchemaValueError(value, schema)).toBeNull();
    expect(validateProjectRobotInvocations(fixture.project, fixture.bindings.catalog)).toEqual([]);
    const argument = inspect(build(fixture).bytes).events[0].args.find(argument => argument.key === "sequence")!;
    expect(argument.tag).toBe(8);
    expect(argument.raw.readBigInt64BE()).toBe(BigInt(value));
    expect(fixture.path.markers[0].invocation!.arguments.sequence).toBe(value);
  });
  it("keeps exact integer grammar, character budgets and NI ranges at the binary boundary", () => {
    for (const value of ["+0042", "0".repeat(1000) + "42", "+0018446744073709551615"]) {
      expect(Buffer.from(encodeBdxArgument({ niType: "U64" }, value).bytes).readBigUInt64BE()).toBe(BigInt(value));
    }
    for (const value of ["", " 42", "42 ", "4.2", "4e2", "0x2a", "++42", "0".repeat(1025), "-1", "+0018446744073709551616"]) {
      expect(() => encodeBdxArgument({ niType: "U64" }, value)).toThrow();
    }
    for (const [niType, value] of [["I8", "+00128"], ["U16", "0065536"], ["I64", "+009223372036854775808"]]) {
      expect(() => encodeBdxArgument({ niType }, value)).toThrow();
    }
  });
  it("retains stationary zero-duration and duplicate initial time samples", () => {
    const f = binaryWriterFixture(false, false);
    f.path.waypoints = buildWaypoints([{ x: 2.2, y: 4, theta: 0, segType: "bezier" }, { x: 2.2, y: 4, theta: 0 }]);
    const built = build(f); expect(built.document.paths[0].totalTimeS).toBe(0); expect(inspect(built.bytes).samples.length).toBeGreaterThan(2);
  });
});

// Linux CI differed from the Mac fixtures by at most two ULP in sample doubles. Check its numerical
// agreement separately, then feed canonical numbers through the real serializer
// so the golden check still covers every byte, including lengths, CRC and SHA.
function buildAgainstGolden(fixture: ReturnType<typeof binaryWriterFixture>, golden: Uint8Array) {
  const built = build(fixture), actual = inspect(built.bytes), expected = inspect(golden);
  const agree = (value: number, reference: number) => {
    expect(Math.abs(value - reference)).toBeLessThanOrEqual(2 * Number.EPSILON * Math.max(1, Math.abs(reference)));
    return reference;
  };
  expect(actual.samples.length).toBe(expected.samples.length);
  expect(actual.events.length).toBe(expected.events.length);
  const document = structuredClone(built.document), selected = document.paths[0];
  selected.totalTimeS = agree(selected.totalTimeS, expected.totals[0]);
  selected.totalDistanceM = agree(selected.totalDistanceM, expected.totals[1]);
  const canonical = buildCanonicalPathState(fixture.path, selected.samples);
  const canonicalForces = built.moduleForcesN.map((forces, index) => forces.map((force, module) => {
    const reference = expected.samples[index][11 + module];
    // Differentiating timestamps magnifies platform-level planner rounding.
    expect(force).toBeCloseTo(reference, 7);
    return reference;
  }) as moduleForces.ModuleForcesN);
  const sampleKeys = ["t", "s", "f", "x", "y", "headingRad", null, "velocityMps", "accelerationMps2", "angularVelocityRadps", "curvatureInvM"] as const;
  selected.samples.forEach((sample, index) => {
    sampleKeys.forEach((key, column) => {
      const value = agree(actual.samples[index][column], expected.samples[index][column]);
      if (key) sample[key] = value;
      else canonical.points[index].tangentRad = value;
    });
  });
  selected.events.forEach((event, index) => {
    event.timeS = agree(event.timeS, expected.events[index].schedule[0]);
    if (event.endTimeS !== undefined) event.endTimeS = agree(event.endTimeS, expected.events[index].schedule[3]);
  });
  const trajectorySpy = vi.spyOn(trajectory, "buildRobotTrajectory").mockReturnValue({ ...built, document });
  const canonicalSpy = vi.spyOn(pathState, "buildCanonicalPathState").mockReturnValue(canonical);
  const forcesSpy = vi.spyOn(moduleForces, "buildModuleForces").mockReturnValue(canonicalForces);
  try { return build(fixture); }
  finally { trajectorySpy.mockRestore(); canonicalSpy.mockRestore(); forcesSpy.mockRestore(); }
}

it("tolerates planner rounding while rejecting meaningful changes to golden sample values", () => {
  const fixture = binaryWriterFixture(false, false), golden = Buffer.from(build(fixture).bytes);
  const secondSampleTime = 32 + 4 + golden.readUInt32BE(32) + 4 + 15 * 8;
  golden.writeBigUInt64BE(golden.readBigUInt64BE(secondSampleTime) + 1n, secondSampleTime);
  golden.writeUInt32BE(crc32(golden.subarray(32)), 20);
  expect(Buffer.from(buildAgainstGolden(fixture, golden).bytes)).toEqual(golden);
  golden.writeDoubleBE(golden.readDoubleBE(secondSampleTime) + 1e-7, secondSampleTime);
  golden.writeUInt32BE(crc32(golden.subarray(32)), 20);
  expect(() => buildAgainstGolden(fixture, golden)).toThrow();
});

it("keeps golden header, CRC and non-planner metadata comparisons exact", () => {
  const fixture = binaryWriterFixture(false, false), original = Buffer.from(build(fixture).bytes);
  for (const offset of [0, 20, 40]) {
    const corrupted = Buffer.from(original);
    corrupted[offset] ^= 1;
    const rebuilt = buildAgainstGolden(fixture, corrupted);
    expect(Buffer.from(rebuilt.bytes)).not.toEqual(corrupted);
  }
});

it("exports 20 ms samples that pass planner validation and rejects ones that outrun the plan (#187)", () => {
  for (const curved of [false, true]) {
    const fixture = binaryWriterFixture(curved, false), samples = build(fixture).document.paths[0].samples;
    const { physicalInput } = canonicalPlanningInput({ path: fixture.path, robot: fixture.project.robot, field: fixture.project.field });
    expect(validateOptimizedTrajectory(physicalInput, samples, { angularKinematics: "sample" }).violations).toEqual([]);
  }
  // The retired subdivision moved positions linearly in time, so a launch outran its exported speed.
  const real = robotSamples.densifyRobotSamples;
  const spy = vi.spyOn(robotSamples, "densifyRobotSamples").mockImplementation((...args) => {
    const dense = real(...args), rows = dense.samples;
    dense.sourceIndices.slice(1).forEach((end, index) => {
      const start = dense.sourceIndices[index];
      for (let row = start + 1; row < end; row += 1) {
        const ratio = (rows[row].t - rows[start].t) / (rows[end].t - rows[start].t);
        for (const key of ["s", "x", "y"] as const) rows[row][key] = rows[start][key] + (rows[end][key] - rows[start][key]) * ratio;
      }
    });
    return dense;
  });
  try { expect(() => build(binaryWriterFixture(false, false))).toThrow(/^Straight path: BDX sample \d+ does not follow the planned speed/); }
  finally { spy.mockRestore(); }
});

// Deliberate regeneration: BORDEAUX_UPDATE_BDX_FIXTURES=1 npx vitest run tests/robotBinary.test.ts
it("matches frozen 1.1 force binary files and independent decoded fixture evidence", () => {
  const directory = path.resolve("labview/tests/fixtures/binary/forces-v1.1-centered");
  if (process.env.BORDEAUX_UPDATE_BDX_FIXTURES === "1") fs.mkdirSync(directory, { recursive: true });
  const manifest: unknown[] = [];
  for (const [name, curved, events] of [["straight-empty", false, false], ["straight-events", false, true], ["curve-events", true, true]] as const) {
    const fixture = binaryWriterFixture(curved, events);
    const built = process.env.BORDEAUX_UPDATE_BDX_FIXTURES === "1" ? build(fixture)
      : buildAgainstGolden(fixture, fs.readFileSync(path.join(directory, name + ".bdx")));
    const decoded = inspect(built.bytes);
    const expected = JSON.stringify({ format: "BDXLV1", testOnly: true, sha256: built.sha256, byteLength: built.bytes.length,
      metadata: { pathId: decoded.strings[0], pathName: decoded.strings[1], plannerId: decoded.strings[2], fieldId: decoded.strings[3], fieldRevision: decoded.strings[4], coordinateSchemaId: decoded.strings[5], commandCatalogId: decoded.strings[6], commandCatalogHash: decoded.strings[7], driveType: 0,
        totalTimeS: decoded.totals[0], totalDistanceM: decoded.totals[1], robotWidthM: decoded.totals[2], robotLengthM: decoded.totals[3], robotMaxSpeedMps: decoded.totals[4] },
      samples: decoded.samples, followSections: decoded.follow, events: decoded.events.map((event) => ({ ...event, args: event.args.map((argument) => ({ key: argument.key, tag: argument.tag, hex: argument.raw.toString("hex") })) })) }, null, 2) + "\n";
    if (process.env.BORDEAUX_UPDATE_BDX_FIXTURES === "1") { fs.writeFileSync(path.join(directory, name + ".bdx"), built.bytes); fs.writeFileSync(path.join(directory, name + ".expected.json"), expected); }
    expect(fs.readFileSync(path.join(directory, name + ".bdx"))).toEqual(Buffer.from(built.bytes));
    expect(fs.readFileSync(path.join(directory, name + ".expected.json"), "utf8").replace(/\r\n/g, "\n")).toBe(expected);
    manifest.push({ name, sha256: built.sha256, bytes: built.bytes.length });
  }
  if (process.env.BORDEAUX_UPDATE_BDX_FIXTURES === "1") {
    fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify({ format: "BDXLV1", testOnly: true, fixtures: manifest }, null, 2) + "\n");
    fs.writeFileSync(path.join(directory, "TEST-ONLY.command-types.json"), binaryWriterFixture().bindings.definitionJson + "\n");
  } else {
    expect(JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"))).toEqual({ format: "BDXLV1", testOnly: true, fixtures: manifest });
  }
});

it("keeps historical 1.1 bytes and robot-local force components across the frame switch", () => {
  const directory = path.resolve("labview/tests/fixtures/binary/forces-v1.1");
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  for (const [name, curved, events] of [["straight-empty", false, false], ["straight-events", false, true], ["curve-events", true, true]] as const) {
    const historical = fs.readFileSync(path.join(directory, name + ".bdx"));
    expect(createHash("sha256").update(historical).digest("hex")).toBe(manifest.fixtures.find((entry: { name: string }) => entry.name === name).sha256);
    const fixture = binaryWriterFixture(curved, events), built = build(fixture);
    const original = inspect(historical), centered = inspect(built.bytes);
    expect(original.strings[5]).toBe("wpilib-blue-origin/2026-welded/1");
    expect(centered.strings[5]).toBe("wpilib-center-origin/2026-andymark/1");
    expect(centered.samples).toHaveLength(original.samples.length);
    // These files predate distance-consistent subdivision (#187) and angular velocities taken from the heading change per
    // metre. On the curve, angular velocity and the forces that follow from it moved slightly; signs and module order did not.
    const plannedSamples = trajectory.buildRobotTrajectory(fixture.project, fixture.bindings.catalog).document.paths[0].samples;
    const planned = new Set(densifyRobotSamples(plannedSamples, plannedSamples.map(() => 0)).sourceIndices);
    original.samples.forEach((sample, index) => {
      expect(centered.samples[index][0]).toBeCloseTo(sample[0], 7);
      if (!planned.has(index)) return;
      const tolerance = curved ? { angularVelocity: 0.03, force: 6 } : { angularVelocity: 5e-8, force: 5e-8 };
      expect(Math.abs(centered.samples[index][9] - sample[9])).toBeLessThan(tolerance.angularVelocity);
      for (const column of [11, 12, 13, 14]) expect(Math.abs(centered.samples[index][column] - sample[column])).toBeLessThan(tolerance.force);
    });
  }
});

it("retains the historical 1.0 fixture layout and trajectory values for reader migration", () => {
  const directory = path.resolve("labview/tests/fixtures/binary/blue-origin");
  for (const [name, curved, events] of [["straight-empty", false, false], ["straight-events", false, true], ["curve-events", true, true]] as const) {
    const bytes = fs.readFileSync(path.join(directory, name + ".bdx"));
    expect(bytes.readUInt16BE(10)).toBe(0);
    expect(bytes.readUInt32BE(16)).toBe(bytes.length - 32);
    expect(bytes.readUInt32BE(20)).toBe(crc32(bytes.subarray(32)));
    const old = inspect(bytes), fixture = binaryWriterFixture(curved, events);
    // Historical fixtures deliberately had no physical drivetrain model.
    fixture.project.robot = createDemoProject().robot;
    const result = trajectory.buildRobotTrajectory(fixture.project, fixture.bindings.catalog).document.paths[0];
    const dense = densifyRobotSamples(result.samples, buildCanonicalPathState(fixture.path, result.samples).points.map(point => point.tangentRad));
    expect(old.samples).toHaveLength(dense.samples.length);
    // Rows inserted by the retired time-linear subdivision (#187) keep only their time-linear columns. Angular velocity
    // now comes from the heading change per metre, which moved it slightly on the curve.
    const planned = new Set(dense.sourceIndices);
    old.samples.forEach((values, index) => {
      const sample = dense.samples[index];
      const expected = [sample.t, sample.s, sample.f, sample.x, sample.y, sample.headingRad, dense.travelHeadings[index],
        sample.velocityMps, sample.accelerationMps2, sample.angularVelocityRadps, sample.curvatureInvM];
      expect(values).toHaveLength(11);
      if (!planned.has(index)) {
        for (const column of [0, 7, 8]) expect(values[column]).toBeCloseTo(expected[column], 9);
        return;
      }
      const point = rotateBlueOriginPoint({ x: values[3], y: values[4] });
      expected[3] -= point.x;
      expected[4] -= point.y;
      for (const column of [5, 6]) {
        const delta = expected[column] - values[column] - Math.PI;
        expect(Math.atan2(Math.sin(delta), Math.cos(delta))).toBeCloseTo(0, 10);
      }
      for (const column of [0, 1, 2, 7, 8, ...(curved ? [] : [9]), 10]) expect(values[column]).toBeCloseTo(expected[column], 9);
      expect(Math.abs(values[9] - expected[9])).toBeLessThan(0.03);
      expect(expected[3]).toBeCloseTo(0, 10);
      expect(expected[4]).toBeCloseTo(0, 10);
    });
  }
});
