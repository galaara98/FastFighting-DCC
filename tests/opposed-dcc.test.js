/**
 * DCC's opposed rolls (core API 43):
 *  - a grapple and breaking a grip: the other side's grapple roll, with the bigger one's size edge, a tie to the
 *    defender (rules.js opposed);
 *  - a creature's words that call for an opposed check against its own side (text.js opposedIn): its modifier as
 *    written, or its score's (Table 1-1, and on past 18 as the book's monsters go), and the check it's made with;
 *  - read as a rider: a save against the creature's roll (save.opposed), and what failing it does (grabbed, hurled
 *    back, a condition); none where the words say no outcome. Its sentence and the next ("Failure means ...").
 * The words here are written for the test, not the book's.
 */
import { describe, expect, test } from "vitest";
import { dccRules } from "../scripts/rules.js";
import { opposedIn, opposedRider, abilityMod, ridersIn, entryRider } from "../scripts/text.js";

const unit = (grapple, size = 5) => ({ spec: { grapple, position: { size } } });

describe("a grapple and a grip, both sides rolling", () => {
  test("the defender's own grapple roll, with its size edge against the grappler's; a tie to the defender", () => {
    expect(dccRules.opposed(unit(3), "grapple", unit(2))).toEqual({ mod: 3, ties: "defender" });
    // (Twice the grappler's size: +4 to its roll. The grappler twice its size: -4.)
    expect(dccRules.opposed(unit(3, 10), "grapple", unit(2, 5)).mod).toBe(7);
    expect(dccRules.opposed(unit(3, 5), "grapple", unit(2, 10)).mod).toBe(-1);
    expect(dccRules.opposed(unit(5, 15), "escape", unit(1, 5)).mod).toBe(13);
    expect(dccRules.opposed(unit(3), "will", unit(2))).toBeNull();
  });

  test("breaking a grip the holder opposes: left to the core's roll", () => {
    expect(dccRules.breakFree({}, { spec: {} }, { key: "grabbed", byId: "x" }, { opposed: true })).toBeNull();
  });
});

describe("an opposed check in a creature's words", () => {
  test("its own side as written, or its score's modifier; the check it's made with", () => {
    expect(opposedIn("The victim must win an opposed Strength check against the brute's 20 Strength (+5).")).toEqual({ type: "str", mod: 5 });
    expect(opposedIn("It must make an opposed Agility check (treat the vine as Agl 16) or be tangled.")).toEqual({ type: "agl", mod: 2 });
    expect(opposedIn("Its grip gives it a +7 modifier on an opposed Strength check.")).toBeNull();
    expect(opposedIn("The target makes an opposed Strength check; for this the jaws grant a +7 modifier.")).toEqual({ type: "str", mod: 7 });
    expect(opposedIn("An opposed Will save against its gaze (+3) or it obeys.")).toEqual({ type: "wil", mod: 3 });
    expect(opposedIn("A DC 12 Fort save or be poisoned.")).toBeNull();
    expect(opposedIn("An opposed Strength check, as the judge sees fit.")).toBeNull();
  });

  test("a score's modifier: Table 1-1, and past 18 as the book's monsters go", () => {
    expect([3, 5, 8, 12, 15, 17, 18, 20, 22, 24].map(abilityMod)).toEqual([-3, -2, -1, 0, 1, 2, 3, 5, 6, 7]);
  });
});

describe("read as a rider", () => {
  test("a save against the creature's roll, and what failing it does", () => {
    const hug = opposedRider("Its foe must win an opposed Strength check against its 22 Strength (+6) or be trapped in a crushing hug.");
    expect(hug).toMatchObject({ kind: "save", grab: true, save: { type: "str", opposed: { mod: 6 } } });
    expect(hug.save.dc).toBe(17);
    const charge = opposedRider("The target makes an opposed Strength check (treat the bull as Str 24) or is hurled back 20'.");
    expect(charge).toMatchObject({ move: { kind: "push", feet: 20 }, save: { type: "str", opposed: { mod: 7 } } });
    expect(opposedRider("An opposed Strength check (+4); nothing more is said.")).toBeNull();
  });

  test("on a stat line's attack: no DC, an opposed check; with a DC, the save as before", () => {
    expect(ridersIn("opposed Str check (+6) or trapped in a hug").effects[0]).toMatchObject({ grab: true, save: { opposed: { mod: 6 } } });
    expect(ridersIn("DC 13 Fort save or paralyzed").effects[0].save).toEqual({ type: "frt", dc: 13 });
  });

  test("in a creature's entry: the sentence naming its attack, and the next for what failing does", () => {
    const entry = "The brute fights with its fists. When its slam lands, the victim must win an opposed Strength check against its 22 Strength (+6). Failure means the victim is trapped in a crushing hug.";
    const read = entryRider(["slam"], entry);
    expect(read.effects).toHaveLength(1);
    expect(read.effects[0]).toMatchObject({ grab: true, save: { type: "str", opposed: { mod: 6 } } });
    // (The next sentence counts only where it says what failing does.)
    const unrelated = "Engulfed, the victim cannot act without an opposed Strength check against the ooze (+1). 2 Its touch paralyzes.";
    expect(entryRider(["engulf"], unrelated).effects).toEqual([]);
  });
});
