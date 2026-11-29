/**
 * Dungeon Crawl Classics adapter: reads dcc actors (Player and NPC) into CombatantSpecs and writes a live battle's
 * turns back onto them.
 * Written against the dcc system 0.70 on Foundry v14, and the XCC module that rides on it.
 *
 * It works from the free system alone: weapons, action dice, deed dice, saves, Luck, hit dice, and a monster's stat
 * line. With the DCC or XCC core book installed it also reads their crit and fumble tables, Mighty Deeds, spell
 * results, Lay on Hands and Turn Unholy (see tables.js); without them, crits add the crit die, deeds and the
 * cleric's skills use rough built-in versions, and spells it can't read are left out.
 */
import { SystemAdapter, parseFormula, part, hasWords, plainText, englishWords, statusesOf } from "./core.js";
import { dccRules } from "./rules.js";
import { tiedStopsSpells } from "./tied.js";
import { plain, statLine, iwrIn, hitDice, actionDice, feet, critOnFor, outcomeIn, saveIn, mendingIn, linksIn, ridersIn, entryRider, thrownIn, limitedIn } from "./text.js";
import { reading } from "./reading.js";
import { classId, archetype } from "./classes.js";
import { DccTables } from "./tables.js";
import { deedsFrom, holdsWeapon, ARMED } from "./deeds.js";
import { spellAction, layOnHandsAction, turnUnholyAction, chanceBetween } from "./spells.js";
import { deriveDccTraits, speaksCommon, monsterKind, animalisticOf, aptitudesOf } from "./traits.js";
import { rankDccLeaders } from "./leadership.js";
import { commitDccChanges, burnable, deathClockOn, describeDccOutcome, conditionsOf, statusFor, statusName, sheetConditions, applyDccDamage, systemAppliesDamage } from "./commit.js";
import { readDccTurn, readDccDamage } from "./read-turn.js";
import { dccAppetite, dccMeatFor, dccIsFood } from "./food.js";
import { unmarkRolled } from "./cards.js";
import { showDccTableRoll } from "./table-cards.js";
import { worthOf, copperOf, coinValues, stowed, takeDccGoods, putDccGoods, dccGoodsOf, dropDccValuables, dccPileContents, dccSkillsOf, dccGiveables } from "./goods.js";
import { dccHints, dccTactics } from "./auto.js";
import { t, saysWord, harmOf } from "./words.js";
import { rollDccStrike } from "./strike-roll.js";
import { rollDccSave, rollDccCheck } from "./check-roll.js";
import { spellTier, rollDccDamage } from "./damage-roll.js";
import { helpAction, grappleAction, hideAction, weakSpot } from "./moves.js";
import { duelTablesFrom, setDuelTables, currentDuelTables } from "./duel.js";
import { deathClockCard } from "./system-cards.js";

/** A signed number from DCC's text fields ("+3", "-1", 4, "d5+3" -> 3 with the die left out). */
function flatOf(value) {
  const text = String(value ?? "").replace(/[+-]?\s*\d*d\d+/gi, "");
  let sum = 0;
  for ( const m of text.matchAll(/([+-]?)\s*(\d+)/g) ) sum += (m[1] === "-" ? -1 : 1) * Number(m[2]);
  return sum;
}
/** The die in a to-hit with a deed die ("+d5+3" -> 5), or null. */
const deedOf = toHit => {
  const m = String(toHit ?? "").match(/(?:^|[+\s])\d*d(\d+)/i);
  return m ? Number(m[1]) : null;
};

const MODES = ["fly", "swim", "climb", "burrow"];

/** Whether the world's crits are strict (the dcc system's setting, on unless it says otherwise). */
function strictCrits() {
  try {
    return game.settings.get("dcc", "strictCriticalHits") !== false;
  } catch ( err ) {
    return true;
  }
}

/**
 * A weapon's crit range (d20-relative: 19 for 19-20) as the rules' critOn for the die it's rolled on. Strict crits (the
 * dcc system's default) scale it to the die's top faces, as the rules do; with them off, it keeps its number, capped at
 * the die (19-24 on a d24, 16 on a d16), given as the d20-relative range that comes to the same.
 */
export function critOnAt(critRange, faces = 20, strict = strictCrits()) {
  const range = Number(critRange) || 20;
  const die = Number(faces) || 20;
  const on = strict ? range : Math.min(range, die) - die + 20;
  return on < 20 ? on : undefined;
}

/**
 * A natural attack (a bite, claws, a slam): what its name says, by the language file's words (FFDCC.Words.Natural;
 * DCC's weapons say nothing else of it), when nothing could be paid for it (a punch dagger, a sword called Sting, are
 * bought). It's no weapon in hand: nothing to knock away, and no hand needed free, unless it's a hand itself (claws, a
 * fist, not a claw or a pincer: FFDCC.Words.NaturalHand). {natural: true, hands}, or {} for a weapon.
 */
export function naturalOf(name, worth = 0) {
  if ( worth > 0 || !saysWord("Natural", name) ) return {};
  return { natural: true, hands: saysWord("NaturalHand", name) ? 1 : 0 };
}
/** What a character carries that it could hand over (or ask for: its kind is the item type). */
const GOODS = ["weapon", "armor", "equipment", "treasure", "ammunition"];
/**
 * A shield: the armor with no fumble die (the system keeps none for one; every armor worn has its own, even going
 * unarmored). It's carried in hand, not worn.
 */
export const isShield = item => item?.type === "armor" && !/\d*d\d+/i.test(String(item.system?.fumbleDie ?? "1d4"));

/**
 * The die it rolls for initiative, as the system has it: its own (a d20), a two-handed weapon's in hand (a d16), or a
 * weapon in hand that sets its own (that one first).
 */
function initiativeDie(actor) {
  let formula = actor.system.attributes?.init?.die || "1d20";
  const held = actor.items.filter(i => i.type === "weapon" && i.system.equipped);
  const twoHanded = held.find(i => i.system.twoHanded);
  const custom = held.find(i => i.system.config?.initiativeDieOverride);
  if ( twoHanded ) formula = twoHanded.system.initiativeDie || "1d16";
  if ( custom ) formula = custom.system.initiativeDie || formula;
  return Number(String(formula).match(/d(\d+)/)?.[1]) || 20;
}

/**
 * Creeping up on a foe, for its side's initiative in an ambush: a thief's Sneak Silently (a halfling's Sneak and Hide),
 * and Agility. Anyone else isn't trained in it (an untrained check's d10 isn't an initiative roll): its initiative as
 * ever. Undefined for none.
 */
export function sneakOf(actor, kind) {
  const sys = actor.system;
  const skill = kind?.thief ? sys.skills?.sneakSilently?.value : kind?.halfling ? sys.skills?.sneakAndHide?.value : null;
  if ( skill === null || skill === undefined || String(skill).trim() === "" ) return undefined;
  return flatOf(skill) + (Number(sys.abilities?.agl?.mod) || 0);
}

/**
 * An XCC brawler's fists. Unarmed: two attacks together, a d16 each, a crit on a natural 16, and no fumble on one alone
 * (only double 1s, which the engine doesn't roll). Armed: a free unarmed attack, a d14, once a round besides its own.
 * To hit and damage: its attack bonus, Strength and Luck (when it helps), on its unarmed damage die. Armor too heavy
 * (a check penalty of -4 or worse): no crits.
 */
export function brawlerFists(actor, { armed, firstDie, crit }) {
  const sys = actor.system;
  const mod = flatOf(sys.details?.attackBonus) + (Number(sys.abilities?.str?.mod) || 0) + Math.max(0, Number(sys.abilities?.lck?.mod) || 0);
  const die = /\d*d\d+/.exec(String(sys.class?.unarmedDamage ?? ""))?.[0] ?? "1d3";
  const damage = [parseFormula(mod ? `${die}${mod > 0 ? "+" : "-"}${Math.abs(mod)}` : die, "bludgeoning")];
  const heavy = (actor.itemTypes?.armor ?? []).some(a => a.system.equipped && Number(a.system.checkPenalty) <= -4);
  const name = game.i18n.has("XCC.Brawler.UnarmedAttack") ? game.i18n.localize("XCC.Brawler.UnarmedAttack") : game.i18n.localize("FFDCC.Unarmed");
  // (Its fists: nothing to knock away, but its hands to punch with.)
  const fist = (id, faces, extra = {}) => ({
    id: `${actor.id}.${id}`, name, kind: "strike", cost: 1, bonus: mod, melee: true, reach: 5, damage,
    die: faces !== firstDie ? faces : undefined, critOn: heavy ? 99 : undefined, crit, natural: true, hands: 1, ...extra
  });
  if ( armed ) return [fist("fist-free", 14, { economy: "bonus" })];
  const one = fist("fist", 16, { fumbleOn: 0 });
  return [{ ...one, id: `${actor.id}.fists`, sequence: [one, { ...one, id: `${one.id}.2` }] }];
}

/** XCC's own words where its module has them, else this module's. */
const xccWord = (key, own) => (game.i18n.has(key) ? game.i18n.localize(key) : game.i18n.localize(own));

/** An XCC Dungeon Hottie's Not in the Face: a round spent defending, its bonus to AC until its next turn. */
export function notInTheFace(actor) {
  const ac = flatOf(actor.system.class?.notInTheFace);
  if ( !(ac > 0) ) return [];
  return [{ id: `${actor.id}.notInTheFace`, name: xccWord("XCC.DungeonHottie.NotInTheFace", "FFDCC.NotInTheFace"), kind: "buff", targets: "self", cost: 1,
    outcome: { mods: { ac }, rounds: 1, label: xccWord("XCC.DungeonHottie.NotInTheFace", "FFDCC.NotInTheFace") } }];
}

/**
 * An XCC Jammer's Disrespect: a performance check (Personality, level and Luck) its foe saves against with Will, or it
 * suffers the Jammer's penalty (a step down the dice chain counted as -2) to attacks, checks and damage for level +
 * Personality rounds. (Its save DC is the check: here, the check's average. The mindless pay it no heed.)
 */
export function disrespect(actor) {
  const sys = actor.system;
  const level = Number(sys.details?.level?.value) || 1;
  const per = Number(sys.abilities?.per?.mod) || 0;
  const bonus = per + level + (Number(sys.abilities?.lck?.mod) || 0);
  const raw = String(sys.class?.disrespectPenalty ?? "-1d");
  const steps = /(-?\d+)\s*d/i.exec(raw);
  const penalty = steps ? Math.abs(Number(steps[1])) * 2 : Math.abs(flatOf(raw)) || 2;
  const label = xccWord("XCC.Status.Disrespected", "FFDCC.Disrespected");
  const disrespected = { mods: { attack: -penalty, checks: -penalty, damage: -penalty }, rounds: Math.max(1, level + per), label };
  return [{ id: `${actor.id}.disrespect`, name: xccWord("XCC.Jammer.Disrespect", "FFDCC.Disrespect"), kind: "control", cost: 1, range: { increment: 60 },
    disrespect: true, save: { type: "wil", dc: Math.round(10.5 + bonus) }, onSave: [disrespected, disrespected, null, null] }];
}

/**
 * What a Lionization row lends ("+2 attack rolls, Willpower saves, Reflex saves, and skill checks; +1 spell checks or
 * Holy Acts"): each part's bonus to all it names, as the engine's mods. Empty for "No effect", and for a botch that
 * helps a foe (the judge's).
 */
export function lionizeMods(text) {
  const mods = {};
  for ( const part of plain(text).toLowerCase().split(";") ) {
    const m = part.match(/([+-]\s*\d+)\s+(.*)/);
    const n = m ? Number(m[1].replace(/\s+/g, "")) : 0;
    if ( !(n > 0) ) continue;
    const put = k => { mods[k] = Math.max(mods[k] ?? 0, n); };
    if ( /\battack/.test(m[2]) ) put("attack");
    if ( /\bsaves?\b/.test(m[2]) ) put("saves");
    if ( /\bchecks?\b|\bholy acts?\b/.test(m[2]) ) put("checks");
    if ( /\bac\b|\barmor class\b/.test(m[2]) ) put("ac");
  }
  return mods;
}

/**
 * An XCC Jammer's Lionize: a performance check (Personality, level and Luck), read on the XCC book's Jammer
 * Lionization table, lionizing one friend within 60 feet for the Jammer's level in rounds (XCC's own words: "lionize
 * their ally"). None without the table: its bonuses are the book's.
 */
export function lionize(actor, rows) {
  if ( !rows?.length ) return [];
  const sys = actor.system;
  const level = Number(sys.details?.level?.value) || 1;
  const mod = (Number(sys.abilities?.per?.mod) || 0) + level + (Number(sys.abilities?.lck?.mod) || 0);
  const label = xccWord("XCC.Status.Lionized", "FFDCC.Lionized");
  const tiers = rows.map(r => ({ min: Math.max(Number(r.range?.[0] ?? -99), -99), max: Number(r.range?.[1] ?? Infinity), mods: lionizeMods(r.text) }))
    .filter(r => Object.keys(r.mods).length)
    .map(({ min, max, mods }) => ({ min, max, damage: [], heal: [], healDice: 0, onSave: null, outcome: { mods, rounds: level, label } }))
    .sort((a, b) => a.min - b.min);
  if ( !tiers.length ) return [];
  const chances = tiers.map(x => chanceBetween(mod, 20, x.min, x.max));
  const castChance = chances.reduce((s, p) => s + p, 0);
  const { min, max, ...typical } = tiers[chances.indexOf(Math.max(...chances))];
  return [{
    id: `${actor.id}.lionize`, name: xccWord("XCC.Jammer.Lionize", "FFDCC.Lionize"), kind: "buff", cost: 1, range: { increment: 60 }, includeSelf: false,
    ...typical, casting: { mod, faces: 20, label: xccWord("XCC.Jammer.PerformanceCheck", "FFDCC.PerformanceCheck") }, tiers, castChance
  }];
}

/**
 * An XCC Half-Orc's Wild Attack with a melee weapon (XCC's sheet: the weapon's crit range down to the Half-Orc's wild
 * crit range, and its Luck modifier, where it helps, on the roll and the damage), laying it open to every foe in reach
 * as it swings (XCC's note: "provokes enemy attack"; core API 29's provokes). The engine rolls it: the system has no
 * card for it but the sheet's own button.
 */
export function wildAttacks(actor, actions, firstDie = 20) {
  const sys = actor.system;
  const luck = Math.max(0, Number(sys.abilities?.lck?.mod) || 0);
  const wild = Number(sys.class?.wildCritRange) || 20;
  const name = xccWord("XCC.HalfOrc.WildAttack", "FFDCC.WildAttack");
  return actions.filter(a => a.kind === "strike" && a.melee && a.itemId).map(a => {
    const item = actor.items.get?.(a.itemId);
    const range = Math.min(wild, Number(item?.system?.critRange) || 20);
    const extra = luck ? [part([], luck, a.damage[0]?.type ?? "untyped")] : [];
    return {
      ...a, id: `${a.id}.wild`, itemId: undefined, name: t("WithWeapon", { action: name, weapon: a.name }),
      bonus: (Number(a.bonus) || 0) + luck, damage: [...a.damage, ...extra], critOn: critOnAt(range, a.die || firstDie), provokes: true, special: true
    };
  });
}

/** How badly a foe that fails to resist a Gnome's Draw Agro wants the gnome: past anything but an obsession of its own. */
const AGRO = 80;

/**
 * An XCC Gnome's Draw Agro: a check (Personality, level, and Luck when it helps) its foe saves against with Will,
 * within 60 feet. Failed, the foe spends its next turn going for the gnome, or pays a step down the dice chain (two from
 * 5th level; a step counted as -2) on its rolls against anyone else (a taunt: the core's). Its save DC is the check:
 * here, the check's average. Only a thinking creature takes the bait.
 */
export function drawAgro(actor) {
  const sys = actor.system;
  const level = Number(sys.details?.level?.value) || 1;
  const bonus = (Number(sys.abilities?.per?.mod) || 0) + level + Math.max(0, Number(sys.abilities?.lck?.mod) || 0);
  const penalty = level >= 5 ? 4 : 2;
  const agro = { taunt: AGRO, defy: { attack: -penalty, checks: -penalty }, rounds: 1, label: xccWord("XCC.Status.Agro", "FFDCC.Agro") };
  return [{ id: `${actor.id}.drawAgro`, name: xccWord("XCC.Gnome.DrawAgro", "FFDCC.DrawAgro"), kind: "control", cost: 1, range: { increment: 60 },
    drawAgro: true, save: { type: "wil", dc: Math.round(10.5 + bonus) }, onSave: [agro, agro, null, null] }];
}

/**
 * An XCC Athlete's wrestling: a grapple (not with a shield in hand), its training die rolled with it like a deed die
 * (onto the roll, and the damage: a d4 and Strength), its own crit range; no crits in armor too heavy.
 */
export function wrestling(actor, { firstDie, crit }) {
  const sys = actor.system;
  if ( (actor.itemTypes?.armor ?? []).some(a => a.system.equipped && isShield(a)) ) return [];
  const str = Number(sys.abilities?.str?.mod) || 0;
  const training = Number(/d(\d+)/.exec(String(sys.class?.trainingDie ?? ""))?.[1]) || undefined;
  const heavy = (actor.itemTypes?.armor ?? []).some(a => a.system.equipped && Number(a.system.checkPenalty) <= -4);
  const range = Number(sys.class?.grappleCritRange) || 20;
  return [{ id: `${actor.id}.wrestle`, name: xccWord("XCC.Athlete.Grapple", "FFDCC.Wrestling"), kind: "strike", cost: 1, bonus: str, melee: true, reach: 5,
    damage: [parseFormula(str ? `1d4${str > 0 ? "+" : "-"}${Math.abs(str)}` : "1d4", "bludgeoning")], deedDie: training,
    critOn: heavy ? 99 : (range < 20 ? range : undefined), crit, effects: [{ kind: "grabbed" }],
    // (Bare hands: nothing to knock away, but both to wrestle with.)
    natural: true, hands: 2 }];
}

/** An XCC brawler's Toughness: so much off every melee blow (a reaction it always has). */
export function toughnessOf(actor) {
  const value = String(actor.system.class?.toughness ?? "").trim();
  const reduce = /d\d+/.test(value) ? parseFormula(value, "untyped") : (flatOf(value) > 0 ? part([], flatOf(value), "untyped") : null);
  if ( !reduce ) return undefined;
  const label = game.i18n.has("XCC.Brawler.Toughness") ? game.i18n.localize("XCC.Brawler.Toughness") : game.i18n.localize("FFDCC.Toughness");
  return [{ id: "toughness", label, on: "hit", reduce, melee: true, passive: true }];
}

/**
 * The most Fleeting Luck or Mojo counted. Its points come one at a time (a natural 20; XCC's Mojo also for a class's
 * own feats, a few at once from a Gnome's Team Mascot die), and any natural 1 on a d14 or bigger at the table takes
 * everyone's, so a pool past twenty was typed in, not earned. (Its player owns the flag that holds it, and can write
 * anything there.)
 */
const FLEETING_MAX = 20;

/** A Fleeting Luck or Mojo flag's points, as counted: a whole number, 0 to FLEETING_MAX (anything else, none). */
export function fleetingPoints(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.max(0, Math.min(FLEETING_MAX, n)) : 0;
}

/**
 * A character's Fleeting Luck or Mojo: XCC's Mojo (the XCC module on: the crawler's own, a flag on it), else DCC's
 * Fleeting Luck when the world has it on (its player's, for all its characters: a flag on the player). Null for none.
 * @returns {{kind: "actor"|"user", id: string, key: string, points: number, label: string}|null}
 */
function fleetingOf(actor) {
  if ( game.modules?.get("xcc")?.active ) {
    return { kind: "actor", id: actor.id, key: `actor:${actor.id}`, points: fleetingPoints(actor.getFlag("xcc", "mojo")),
      label: game.i18n.has("XCC.MojoTitle") ? game.i18n.localize("XCC.MojoTitle") : game.i18n.localize("DCC.FleetingLuck") };
  }
  let on = false;
  try {
    on = !!game.settings.get("dcc", "enableFleetingLuck");
  } catch ( err ) { /* no such setting */ }
  if ( !on ) return null;
  const player = game.users?.find(u => !u.isGM && actor.testUserPermission?.(u, "OWNER"));
  if ( !player ) return null;
  return { kind: "user", id: player.id, key: `user:${player.id}`, points: fleetingPoints(player.getFlag("dcc", "fleetingLuckValue")), label: game.i18n.localize("DCC.FleetingLuck") };
}

/** What kind of creature the system files it as, by its crit table (traits.js monsterKind); null for a character. */
const kindOf = actor => (actor.type === "Player" ? null : monsterKind(actor.system.attributes?.critical?.table, CONFIG.DCC?.monsterCriticalHits));

/**
 * The languages it speaks: its sheet's; with none listed, Common for every character and any creature the system files
 * as one of the people (by its crit table), else as its name says (traits.js speaksCommon).
 */
function languagesOf(actor, { pc, flags = {} }) {
  const listed = String(actor.system.details?.languages ?? "").split(/[,;/]/).map(s => s.trim().toLowerCase()).filter(Boolean);
  if ( listed.length ) return listed;
  return speaksCommon({ pc, kind: kindOf(actor), name: actor.name, mindless: !!flags.mindless, beast: !!flags.beast }) ? ["common"] : [];
}

/** DCC's abilities, by its keys. */
const ABILITIES = ["str", "agl", "sta", "per", "int", "lck"];

/** A word the system (or a module) has, in the reader's language; null when it has none. */
const word = key => (key && game.i18n.has(key) ? game.i18n.localize(key) : null);

/**
 * A dwarf's shield bash, as the system knows it: the weapon its dwarf sheet makes, with the system's name for it (in the
 * reader's language: it's how the system itself finds it again; or in English, as an untranslated book names it) or its
 * picture; or XCC's name for it.
 */
export function isShieldBash(w) {
  const named = String(w.name ?? "").trim().toLowerCase();
  const keys = ["DCC.ShieldBash", "XCC.Dwarf.ShieldBash"];
  if ( named && keys.flatMap(k => [word(k), englishWords(k)]).some(n => n && n.trim().toLowerCase() === named) ) return true;
  const img = CONFIG.DCC?.macroImages?.shieldBash;
  return !!img && w.img === img;
}

/** A sheet text field's text (the system keeps some as {value}, older data as the text itself). */
const textOf = v => String((v && typeof v === "object" ? v.value : v) ?? "").trim();

/** A weapon's name as a class sheet matches it to the one it names (XCC's way: letters only, no parentheses). */
const weaponKey = name => String(name ?? "").toLowerCase().replace(/\(.*?\)/g, "").replace(/[^\p{L}]/gu, "");

/** The fields an active effect changes with the birth augur's Luck modifier. */
const augurKeys = effect => (effect?.system?.changes ?? effect?.changes ?? [])
  .filter(c => /birthAugurLuckMod/.test(String(c?.value ?? ""))).map(c => String(c.key ?? ""));

/**
 * Whether it's in one of the world's parties (DCC's Party actors, whose members are a flag on them); undefined when
 * the world keeps none.
 */
function inPartyOf(actor) {
  const parties = game.actors?.filter?.(a => a.type === "Party") ?? [];
  if ( !parties.length ) return undefined;
  // (A token's own copy of an actor has its actor's id.)
  return parties.some(p => [p.getFlag?.("dcc", "partyMembers") ?? []].flat().some(m => m?.id === actor.id));
}

/**
 * What a character's birth augur adds to its saves, where it's one the rules have for saves (its sheet's words for it,
 * "Guardian angel (Saving throws to escape traps)", by the language file's FFDCC.Words.AugurTrapSaves): its Luck
 * modifier on saves against traps (core API 29: an effect a hazard sets off is a trap).
 */
export function augurSaves(actor) {
  const d = actor?.system?.details ?? {};
  const governs = String(d.birthAugur ?? "").match(/\(([^)]*)\)/)?.[1] ?? "";
  if ( !governs || !saysWord("AugurTrapSaves", governs) ) return [];
  const mod = Number.isFinite(Number(d.birthAugurLuckMod)) && d.birthAugurLuckMod !== "" && d.birthAugurLuckMod !== null
    ? Number(d.birthAugurLuckMod) : Number(actor.system?.abilities?.lck?.mod) || 0;
  return mod ? [{ bonus: mod, vs: ["trap"] }] : [];
}

/**
 * Things carried that are thrown to harm, as their descriptions say (text.js thrownIn: holy water, a flask of oil): a
 * missile attack each, at the missile attack bonus (a character's, with Agility), its count its resource (`item:<id>`:
 * the sheet's quantity, spent as thrown). The engine rolls it: the system's attack card is a weapon's.
 */
export function thrownActions(actor) {
  const sys = actor.system ?? {};
  const out = [];
  for ( const item of actor.items ?? [] ) {
    if ( !["equipment", "treasure"].includes(item.type) ) continue;
    const quantity = Math.max(0, Number(item.system?.quantity ?? 1) || 0);
    const read = quantity > 0 ? thrownIn(item.system?.description?.value ?? "") : null;
    if ( !read ) continue;
    const missile = sys.details?.attackHitBonus?.missile?.value;
    const bonus = missile !== undefined && missile !== null && missile !== "" ? flatOf(missile) : flatOf(sys.details?.attackBonus) + (Number(sys.abilities?.agl?.mod) || 0);
    out.push({
      id: `${actor.id}.thrown.${item.id}`, name: item.name, kind: "strike", cost: 1, bonus, melee: false, thrown: true,
      range: { increment: read.range }, damage: read.damage, resource: `item:${item.id}`, pool: quantity,
      ...(read.unholyOnly ? { unholyOnly: true } : {}), traits: []
    });
  }
  return out;
}

/** Are a stat line's attack and a weapon on the sheet the same ("bite" and "Bite"; "claw" and "Claws")? */
export const sameAttack = (said, name) => {
  const a = String(said ?? "").toLowerCase().replace(/s\b/g, "").trim();
  const b = String(name ?? "").toLowerCase().replace(/s\b/g, "").trim();
  return !!a && !!b && (a === b || b.includes(a) || a.includes(b));
};

/**
 * What follows a hit, as engine actions (text.js followUpsIn): rend, its damage after so many hits on one foe this turn
 * with the attack it names (any melee attack where it names none); constriction, its damage on one it holds. Free (DCC
 * plays them as part of the attack), no roll, once a turn. Named as the stat line names them.
 */
export function followUpActions(actorId, followUps = [], actions = []) {
  const melee = actions.filter(a => a.kind === "strike" && a.melee);
  const out = [];
  for ( const [i, f] of followUps.entries() ) {
    const damage = parseFormula(f.damage, "untyped");
    const base = { id: `${actorId}.follow${i}`, kind: "auto", economy: "free", cost: 1, oncePerTurn: true, melee: true, reach: 5, traits: [], damage: [damage] };
    if ( f.kind === "rend" ) {
      const ids = (f.with ? melee.filter(a => sameAttack(f.with, a.name)) : melee).map(a => a.id);
      if ( ids.length ) out.push({ ...base, name: t("Rend"), requires: { hits: { n: f.n, with: ids } } });
    } else if ( f.kind === "hold" ) out.push({ ...base, name: t("Constrict"), requires: { holding: true } });
  }
  return out;
}

/**
 * A special its stat line names without stats, as its entry tells it (text.js limitedIn), as an engine action: a save
 * against its damage (half on a save where it says so), over its area (a cone or a line from it, a burst where it's
 * aimed) or at one foe; so many times a fight, back after so many rounds where it says.
 */
export function limitedAction(actorId, l) {
  const area = l.area ? { targets: 3, ...l.area } : null;
  const fromIt = !!area && area.shape !== "burst";
  return {
    id: `${actorId}.limited`, name: l.name, kind: "save", cost: 1, ability: true, traits: [],
    save: { type: l.save.type, dc: l.save.dc, basic: !!l.save.half }, damage: l.damage,
    ...(fromIt ? { range: { increment: area.feet ?? 30, max: area.feet ?? 30, noPenalty: true }, melee: false } : { range: { increment: 30 } }),
    ...(area ? { area } : {}),
    uses: l.uses, ...(l.cooldown ? { cooldown: l.cooldown } : {})
  };
}

/**
 * What it could be talked (or robbed) out of: coins, what it carries put away, the weapons and shield in its hands, and
 * the armor it wears; each with how many and what one is worth (copper). Not a container (all in it would go too).
 */
export function valuablesOf(actor) {
  const stowedThings = [];
  const wielded = [];
  const worn = [];
  for ( const i of actor.items ) {
    if ( !GOODS.includes(i.type) ) continue;
    const thing = { id: i.id, name: i.name, value: worthOf(i), quantity: Math.max(1, Number(i.system?.quantity ?? 1) || 1), category: i.type };
    if ( !(thing.value > 0) ) continue;
    if ( stowed(i) ) stowedThings.push(thing);
    else if ( i.type === "weapon" || isShield(i) ) wielded.push(thing);
    else worn.push(thing);
  }
  return {
    money: copperOf(actor.system.currency),
    denominations: Object.entries(coinValues()).sort((a, b) => b[1] - a[1]).map(([key, value]) => ({ key, label: t(`Coin.${key}`), value })),
    stowed: stowedThings,
    wielded,
    worn
  };
}

export class DccAdapter extends SystemAdapter {
  static systemId = "dcc";

  #tables = new DccTables();

  /** The system's birth augur effects (the core book's), once read: each one's name, lower case, and the fields it changes. */
  #augurs = null;

  get label() {
    return game.modules.get("xcc")?.active ? t("LabelXcc") : t("Label");
  }

  get rules() {
    return dccRules;
  }

  /**
   * The same rules for the planner's background workers (the core's API 22): rules.js and what it imports touch nothing
   * of Foundry's; the one world setting they read (tied.js) goes along as data (rules.js dccRulesFor).
   */
  workerRules() {
    return { url: new URL("./rules.js", import.meta.url).href, exportName: "dccRulesFor", data: { tiedStopsSpells: tiedStopsSpells(), duelTables: currentDuelTables() } };
  }

  canHandle(actor) {
    return !!actor && ["Player", "NPC"].includes(actor.type);
  }

  /* -------------------------------------------- */

  async toCombatantSpec(tokenDoc) {
    const actor = tokenDoc.actor;
    if ( !this.canHandle(actor) ) return null;
    // (The words its stat line and the books' tables are read by: loaded at startup, waited for here.)
    await reading();
    const sys = actor.system;
    const { pc, line, cls, kind, hd, level, dice } = this.#caster(actor);
    if ( pc ) await this.#loadAugurs();
    const luck = Number(sys.abilities?.lck?.value) || 0;
    const luckMod = Number(sys.abilities?.lck?.mod) || 0;

    const speeds = { walk: feet(sys.attributes?.speed?.value) ?? 30 };
    if ( feet(sys.attributes?.speed?.swim) ) speeds.swim = feet(sys.attributes.speed.swim);
    if ( feet(sys.attributes?.speed?.fly) ) speeds.fly = feet(sys.attributes.speed.fly);
    for ( const mode of MODES ) if ( line[mode] && !speeds[mode] ) speeds[mode] = line[mode];

    const defenses = {
      ac: Number(sys.attributes?.ac?.value) || 10,
      frt: flatOf(sys.saves?.frt?.value),
      ref: flatOf(sys.saves?.ref?.value),
      wil: flatOf(sys.saves?.wil?.value),
      // (Its Strength, Agility and Stamina, for an opposed check made with one: core API 43, text.js opposedRider.)
      str: Number(sys.abilities?.str?.mod) || 0,
      agl: Number(sys.abilities?.agl?.mod) || 0,
      sta: Number(sys.abilities?.sta?.mod) || 0
    };

    // (A pushback row measures by the warrior: its speed, and its token across, in feet, as the core's spec.position has it.)
    const body = (Number(tokenDoc.width) || 1) * (Number(tokenDoc.parent?.grid?.distance) || 5);
    const deeds = deedOf(sys.details?.attackBonus) ? deedsFrom(await this.#tables.deeds(), { speed: speeds.walk, body }) : null;
    const { actions, shieldBash, freeAttack } = await this.#actions(actor, { pc, kind, level, dice, luckMod, line, deeds: !!deeds });
    const resources = {};
    const boosts = [];
    // Fleeting Luck (DCC's, a player's) or Mojo (XCC's, the crawler's own): spent first, it's gone soon anyway.
    const fleeting = pc ? fleetingOf(actor) : null;
    if ( fleeting ) {
      resources.fleeting = fleeting.points;
      boosts.push({ pool: "fleeting", shared: fleeting.key, label: fleeting.label, per: 1, recovers: true });
    }
    if ( pc ) {
      // Luck burned on a roll (a halfling's counts double and can go to a friend; a thief rolls its luck die).
      resources.luck = luck;
      boosts.push({
        pool: "luck", label: game.i18n.localize("FFDCC.Luck"), keep: Math.min(6, luck),
        per: kind.halfling ? 2 : 1,
        faces: kind.thief ? (Number(String(sys.class?.luckDie ?? "").match(/d(\d+)/)?.[1]) || 3) : undefined,
        allies: kind.halfling ? 1 : 0, range: kind.halfling ? 30 : undefined,
        recovers: kind.thief || kind.halfling
      });
      // Spellburn: Strength, Agility and Stamina burned on a spell check (a wizard's or an elf's).
      if ( actions.some(a => a.casting?.lostOnFail) ) {
        const spare = burnable(sys.abilities);
        if ( spare > 0 ) {
          resources.spellburn = spare;
          boosts.push({ pool: "spellburn", label: game.i18n.localize("FFDCC.Spellburn"), kinds: ["cast"] });
        }
      }
    }

    // (Things thrown, by their count on the sheet.)
    for ( const a of actions ) if ( a.resource && a.pool !== undefined ) resources[a.resource] = a.pool;
    const derived = this.deriveTraits(actor, { line, casts: actions.some(a => a.casting), level });
    const iwr = iwrIn(line);
    // Grappling (opposed attack rolls): its attack bonus and the better of Strength and Agility; a monster's, its best
    // melee attack's bonus and its Hit Dice in their place.
    const grapple = pc ? flatOf(sys.details?.attackBonus) + Math.max(Number(sys.abilities?.str?.mod) || 0, Number(sys.abilities?.agl?.mod) || 0)
      : Math.max(0, ...actions.filter(a => a.melee && a.kind === "strike").map(a => Number(a.bonus) || 0)) + hd.level;
    const fumble = pc ? await this.#fumble(sys, luckMod) : null;
    const mending = pc ? null : await this.#mending(sys, line);
    return {
      id: tokenDoc.id,
      tokenId: tokenDoc.id,
      actorId: actor.id,
      actorUuid: actor.uuid,
      name: tokenDoc.name ?? actor.name,
      img: tokenDoc.texture?.src ?? actor.img,
      kind: pc ? "pc" : "npc",
      className: cls,
      level,
      hp: { value: Number(sys.attributes?.hp?.value) || 0, max: Number(sys.attributes?.hp?.max) || 1, temp: Number(sys.attributes?.hp?.temp) || 0 },
      hitDie: hd.faces,
      defenses,
      shield: null, // a DCC shield is in the AC
      initiative: { mod: flatOf(sys.attributes?.init?.value), die: initiativeDie(actor), stealth: line.stealth ?? sneakOf(actor, kind) },
      // (What its stat line's specials say: saves it's better at, auras foes save against, what only magic or silver
      // harms, damage it shrugs off, and that it's never caught unready: core API 29's alert.)
      saveVs: [...(line.saveVs ?? []), ...(pc ? augurSaves(actor) : [])].length ? [...(line.saveVs ?? []), ...(pc ? augurSaves(actor) : [])] : undefined,
      auras: line.auras?.length ? line.auras.map((a, i) => ({
        id: `${actor.id}.aura${i}`, key: a.label.toLowerCase(), label: a.label, range: a.range, save: a.save,
        byDegree: [a.outcome, a.outcome, null, null], when: "both", traits: [], foesOnly: true
      })) : undefined,
      harmedOnlyBy: line.harmedOnlyBy,
      reduction: line.reduction,
      alert: line.neverSurprised || undefined,
      speeds,
      actions,
      actionDice: dice,
      shieldBash,
      freeAttack,
      // (Whose Fleeting Luck or Mojo it is, so a live battle writes it back to the right one.)
      fleeting: fleeting ? { key: fleeting.key, kind: fleeting.kind, id: fleeting.id, points: fleeting.points } : undefined,
      deeds,
      // An XCC brawler's Toughness: so much off every melee blow.
      reactions: kind.brawler ? toughnessOf(actor) : undefined,
      // An XCC Dungeon Hottie's Too Cute to Die (not used yet this level); an Acrobat's (or Half-Elf's) acrobatics.
      tooCute: pc && kind.hottie && !sys.class?.tooCuteUsed ? true : undefined,
      acrobatics: pc && kind.acrobat ? { mod: flatOf(sys.skills?.acrobatics?.value) + (Number(sys.abilities?.agl?.mod) || 0) } : undefined,
      fumble,
      // (A stat line's half and double damage; and the weak spot a Puzzle-Maniac goes for: harm it guards less well.)
      iwr: { ...iwr, exploit: weakSpot(iwr.resist) },
      grapple,
      // Mending of its own, from its stat line (or its entry in a book): regeneration, healing each round (#mending).
      regen: mending?.regen ?? undefined,
      fastHealing: mending?.fastHealing ?? undefined,
      // Breaking free (of a grip, bonds, a web): the grapple roll again, on its first action die, against the hold's DC
      // (rules.js). Its own grip is broken against 10 + its grapple, as a Grapple at it is (rules.defenseDc).
      escapeWork: { mod: grapple, faces: dice[0] !== 20 ? dice[0] : undefined },
      escapeDC: 10 + grapple,
      // Binding a friend's wound (homebrew; a player character): the friend's Luck decides (rules.firstAid).
      firstAid: pc ? { mod: 0, skill: t("BindWounds") } : null,
      resources,
      boosts: boosts.length ? boosts : null,
      // Sizing a foe up (a Lore-Collector): what it can recall or work out, an Intelligence check against DC 10. Not
      // for the mindless (constructs too): nothing in there to work anything out.
      sizeUp: derived.flags.mindless ? undefined : { mod: Number(sys.abilities?.int?.mod) || 0, dc: 10, label: game.i18n.localize("FFDCC.IntelligenceCheck") },
      luck,
      // A player character's Luck works against a monster's crits.
      critAgainst: pc ? luckMod : 0,
      unholy: !!(line.undead || line.unholy),
      alignment: String(sys.details?.alignment ?? "n").toLowerCase()[0],
      traits: Object.fromEntries(Object.entries(derived.traits).map(([k, v]) => [k, { base: v, fudge: 0 }])),
      traitReasons: derived.reasons,
      flags: { ...derived.flags },
      // (Whether it fights as an animal does: the core's behavior/animal.js.)
      animalistic: animalisticOf({ pc, beast: !!derived.flags.beast, mindless: !!derived.flags.mindless, int: pc ? NaN : Number(sys.abilities?.int?.value), languages: languagesOf(actor, { pc, flags: derived.flags }) }),
      // (What it's like, on the core's hidden scale: traits.js aptitudesOf. Core API 23.)
      aptitudes: aptitudesOf({ pc, mods: Object.fromEntries(ABILITIES.map(a => [a, sys.abilities?.[a]?.mod])), mindless: !!derived.flags.mindless, beast: !!derived.flags.beast }),
      diesAtZero: !pc,
      // (Statuses on the token that the fight would feel: commit.js, which writes them too.)
      conditions: conditionsOf(actor),
      // (Searching and spotting is Intelligence in DCC; listening, Luck: a character's, in rules.js modifiers.check.)
      perception: Number(sys.abilities?.int?.mod) || 0,
      ...(pc ? { listen: luckMod } : {}),
      // (Whose patron it invokes: two invocations of the same one cancel in a spell duel.)
      patron: String(sys.class?.patron ?? "").trim().toLowerCase() || null,
      // (An employer's Personality steadies its retainers.)
      personality: Number(sys.abilities?.per?.mod) || 0,
      // (Infravision sees in the dark: the core's lowlight.)
      senses: this.#infravision(kind, line) ? { lowlight: this.#infravision(kind, line) } : {},
      // (Armed: a weapon in hand, something a disarming deed can knock away; not one that has only claws and fangs.)
      creatureTraits: [line.undead ? "undead" : pc ? "humanoid" : "", holdsWeapon(actions) ? ARMED : ""].filter(Boolean),
      social: {
        pitches: {
          persuade: { skill: game.i18n.localize("FFDCC.Personality"), mod: Number(sys.abilities?.per?.mod) || 0 },
          intimidate: { skill: game.i18n.localize("FFDCC.Personality"), mod: Math.max(Number(sys.abilities?.per?.mod) || 0, Number(sys.abilities?.str?.mod) || 0) },
          deceive: { skill: game.i18n.localize("FFDCC.Personality"), mod: Number(sys.abilities?.per?.mod) || 0 }
        },
        resist: {
          persuade: { dc: 10 + defenses.wil, label: t("Will") },
          intimidate: { dc: 10 + defenses.wil, label: t("Will") },
          deceive: { dc: 10 + Math.max(defenses.wil, Number(sys.abilities?.int?.mod) || 0), label: t("Will") },
          steal: { dc: 10 + Math.max(defenses.ref, Number(sys.abilities?.int?.mod) || 0), label: t("Reflex") }
        },
        resolve: defenses.wil - (Math.floor(level / 2) + 1),
        languages: languagesOf(actor, { pc, flags: derived.flags }),
        // (Telepathy, or every language its sheet says: it talks with anyone who has a language. FFDCC.Words.AnyLanguage.)
        anyLanguage: (!derived.flags.mindless && saysWord("AnyLanguage", String(sys.details?.languages ?? ""))) || undefined,
        mindless: !!derived.flags.mindless
      },
      // A thief's skills; anyone else's an untrained check (a d10, and Agility), as the rules have it for skills.
      theft: kind.thief ? { skill: game.i18n.localize("FFDCC.PickPockets"), mod: flatOf(sys.skills?.pickPockets?.value) + (Number(sys.abilities?.agl?.mod) || 0) }
        : pc ? { skill: game.i18n.localize("FFDCC.PickPockets"), mod: Number(sys.abilities?.agl?.mod) || 0, faces: 10 } : null,
      doorWork: {
        force: { mod: Number(sys.abilities?.str?.mod) || 0 },
        pick: kind.thief ? { mod: flatOf(sys.skills?.pickLock?.value) + (Number(sys.abilities?.agl?.mod) || 0) } : pc ? { mod: Number(sys.abilities?.agl?.mod) || 0, faces: 10 } : null
      },
      valuables: valuablesOf(actor),
      leadership: this.#leadershipEntry(actor, tokenDoc.id, level, kind)
    };
  }

  /* -------------------------------------------- */

  /**
   * Who it is as its actions are built (and a spell's results read again: its caster level): a player's character or
   * not, its stat line, class, Hit Dice, level and action dice.
   */
  #caster(actor) {
    const sys = actor.system;
    const pc = actor.type === "Player";
    const line = statLine(sys.details?.notes?.value ?? "");
    const cls = pc ? this.#classOf(actor) : null;
    const hd = hitDice(sys.attributes?.hitDice?.value);
    const level = pc ? (Number(sys.details?.level?.value) || 0) : Math.max(Number(sys.details?.level?.value) || 0, hd.level);
    return { pc, line, cls, kind: archetype(cls), hd, level, dice: actionDice(this.#actionDiceText(sys)) };
  }

  /**
   * The class: the sheet's own record of it, else the sheet chosen for this actor or token (a pregen whose class
   * sheet hasn't been opened yet), else the class name.
   */
  #classOf(actor) {
    let sheetName = actor.getFlag?.("core", "sheetClass") ?? actor.flags?.core?.sheetClass ?? "";
    if ( !sheetName ) {
      try {
        sheetName = actor._getSheetClass?.()?.name ?? "";
      } catch ( err ) { /* no sheet to read */ }
    }
    return classId({ sheetClass: actor.system.details?.sheetClass, sheetName, className: actor.system.class?.className });
  }

  /** The class's name as its sheet shows it: XCC's in its own words, DCC's in the system's, else the sheet's text. */
  #className(actor, cls) {
    const c = actor.system.class ?? {};
    const path = String(c.localizationPath ?? "");
    const pascal = String(cls ?? "").replace(/(?:^|-)(\w)/g, (m, ch) => ch.toUpperCase());
    return word(path && `${path}.ActorSheet${path.split(".").pop()}`) ?? word(cls && `DCC.${pascal}`) ?? (textOf(c.className) || null);
  }

  /** Reads the system's birth augur effects once (the core book's, where the system's settings point). */
  async #loadAugurs() {
    if ( this.#augurs ) return;
    this.#augurs = [];
    const pack = game.packs?.get(CONFIG.DCC?.birthAugurEffectsPack ?? "");
    if ( !pack ) return;
    try {
      for ( const e of await pack.getDocuments() ) this.#augurs.push({ name: String(e.name ?? "").toLowerCase(), keys: augurKeys(e) });
    } catch ( err ) { /* none to read */ }
  }

  /**
   * Its birth augur: the sign's name, its Luck modifier at birth, and the fields its effect changes (the effect on the
   * character, else the system's own for that sign, found by name as the system's importer finds it). Null for none.
   */
  #augurOf(actor) {
    const d = actor.system.details ?? {};
    const effect = [...(actor.effects ?? [])].find(e => augurKeys(e).length);
    const name = String(d.birthAugur ?? "").replace(/\s*\(.*$/, "").trim() || String(effect?.name ?? "").replace(/\s*:.*$/, "").trim();
    if ( !name ) return null;
    const keys = effect ? augurKeys(effect) : this.#augurs?.find(a => a.name.startsWith(name.toLowerCase()))?.keys ?? [];
    return { name, mod: Number(d.birthAugurLuckMod) || 0, keys };
  }

  /**
   * The action dice the dcc system itself uses: its configured list, unless that still holds the default while the
   * stat block's own says more (an old or compendium monster).
   */
  #actionDiceText(sys) {
    const config = String(sys.config?.actionDice ?? "").trim();
    const value = String(sys.attributes?.actionDice?.value ?? "").trim();
    if ( !config ) return value;
    if ( config === "1d20" && value && value !== config ) return value;
    return config;
  }

  /**
   * A creature's mending of its own, as the core plays it: regeneration (spec.regen: so much each round, stopped for a
   * turn by what it can't regenerate from; at 0 it's dead, as any DCC monster, unless it regenerates even the round
   * it's killed: then a last burst, rules.js onDropped) and healing each round (spec.fastHealing). From its stat line;
   * a stat line that only names its regeneration (a troll's) leaves how much to its entry in a book, which it links to,
   * when that's installed. Null for none.
   */
  /**
   * A stat-line attack's rider (text.js ridersIn); one it only names ("plus disease"), as the creature's entry in the
   * book says it (entryRider), where the stat line links one.
   */
  async #rider(sys, attack) {
    const read = ridersIn(attack.rider);
    if ( read.effects.length ) return read;
    for ( const uuid of linksIn(sys.details?.notes?.value) ) {
      const entry = await this.#tables.entry(uuid);
      // (An attack with no rider of its own: an opposed check its entry ties to it, "when its slam lands", a special
      // such as the ogre's bear hug. Core API 43, text.js opposedRider.)
      const said = entryRider(attack.rider ? [attack.rider, attack.name] : [attack.name], entry);
      // (Named for the attack, not the entry's whole sentence.)
      const kept = attack.rider ? said.effects : said.effects.filter(e => e.save?.opposed).map(e => ({ ...e, label: attack.name }));
      if ( kept.length ) return { effects: [...read.effects, ...kept], damage: read.damage };
    }
    return read;
  }

  /** A special the stat line names without stats, from the first linked entry that tells it (text.js limitedIn). */
  async #limited(sys) {
    const notes = sys.details?.notes?.value ?? "";
    for ( const uuid of linksIn(notes) ) {
      const said = limitedIn(notes, await this.#tables.entry(uuid));
      if ( said ) return said;
    }
    return null;
  }

  async #mending(sys, line) {
    let { regen, fastHealing } = line;
    if ( !regen && line.regenNamed ) {
      for ( const uuid of linksIn(sys.details?.notes?.value) ) {
        const said = mendingIn(await this.#tables.entry(uuid));
        if ( !said.regen && !said.fastHealing ) continue;
        ({ regen } = said);
        fastHealing ??= said.fastHealing;
        break;
      }
    }
    if ( !regen && !fastHealing ) return null;
    return {
      regen: regen ? { amount: regen.amount, stoppedBy: regen.stoppedBy, ...(regen.burst ? { burst: true, dice: regen.dice } : { needsHp: true }) } : null,
      fastHealing: fastHealing || null
    };
  }

  #infravision(kind, line) {
    if ( line.infravision ) return line.infravision;
    if ( kind.dwarf || kind.elf ) return 60;
    if ( kind.halfling ) return 30;
    return 0;
  }

  /** The fumble table a character rolls on, with its fumble die (from its armor) and Luck. */
  async #fumble(sys, luckMod) {
    const rows = await this.#tables.fumble();
    if ( !rows?.length ) return null;
    const die = parseFormula(String(sys.attributes?.fumble?.die || "1d4"));
    // (Luck's way round: its Active Effects' adjustment, the Broken Star augur's, lowers the roll too. sys 0.70.74.)
    return { die, mod: -luckMod - (Number(sys.attributes?.fumble?.otherMod) || 0), rows };
  }

  /* -------------------------------------------- */

  async #actions(actor, { pc, kind, level, dice, luckMod, line, deeds }) {
    const sys = actor.system;
    const actions = [];
    let shieldBash = false;
    const firstDie = dice[0] ?? 20;
    const weapons = actor.itemTypes?.weapon ?? actor.items.filter(i => i.type === "weapon");
    const hands = { primary: null, offHand: null };
    for ( const w of weapons ) {
      if ( w.system.equipped === false ) continue;
      const action = await this.#weaponAction(actor, w, { pc, firstDie, luckMod, line, deeds, kind });
      if ( !action ) continue;
      // Two-weapon fighting (Table 4-3): the system has already stepped each hand's action die down the dice chain;
      // a hand that can't crit doesn't, and one that crits only on its die's highest face (a halfling's) does so.
      if ( w.system.twoWeaponPrimary || w.system.twoWeaponSecondary ) {
        const rule = String(w.system.twoWeaponCritRule ?? "");
        if ( rule && rule === game.i18n.localize("DCC.TwoWeaponCritNone") ) action.critOn = 21;
        else if ( rule ) action.critOn = 20;
        hands[w.system.twoWeaponPrimary ? "primary" : "offHand"] ??= action;
      }
      // A dwarf's shield bash: an extra attack with its own die, every round.
      if ( kind.dwarf && isShieldBash(w) ) {
        action.economy = "bonus";
        shieldBash = true;
      }
      actions.push(action);
    }
    // Fighting with both: an attack with each hand, together.
    if ( hands.primary && hands.offHand ) {
      const { primary, offHand } = hands;
      actions.push({ ...primary, id: `${actor.id}.two-weapons`, name: t("TwoWeapons", { main: primary.name, off: offHand.name }), itemId: undefined,
        sequence: [primary, offHand].map(a => ({ ...a, id: `${a.id}.two-weapons` })),
        // (A halfling fumbles only when both hands roll a 1: the fumble table once, after both. Core API 29.)
        ...(kind.halfling ? { fumble: "all" } : {}) });
    }
    // A monster with no weapons on its sheet: its stat line's attacks.
    if ( !pc && !actions.length ) {
      for ( const [i, a] of line.attacks.entries() ) {
        if ( !a.damage ) continue;
        const rider = await this.#rider(sys, a);
        actions.push({
          id: `${actor.id}.atk${i}`, name: a.name, kind: "strike", cost: 1, bonus: a.bonus, melee: a.melee, reach: a.melee ? 5 : undefined,
          range: a.melee ? null : { increment: 60 }, damage: [...harmOf(a.damage, a.name), ...rider.damage],
          critOn: critOnFor(line.critNatural, firstDie) ?? undefined, crit: await this.#crit(sys, null, 0),
          effects: rider.effects.length ? rider.effects : undefined, ...naturalOf(a.name)
        });
      }
    }
    // What follows a hit, as its stat line says: rend (so many hits on one foe this turn) and constriction (on one it
    // holds), each its damage, no roll, once a turn.
    if ( !pc ) actions.push(...followUpActions(actor.id, line.followUps, actions));
    // A special its stat line names without stats (a breath weapon), as its entry in the book tells it, so many times.
    if ( !pc ) {
      const limited = await this.#limited(sys);
      if ( limited ) actions.push(limitedAction(actor.id, limited));
    }
    // An XCC brawler's fists (fighting unarmed, or a free punch besides its weapon).
    const armed = actions.some(a => a.melee && a.kind === "strike");
    const fists = pc && kind.brawler ? brawlerFists(actor, { armed, firstDie, crit: await this.#crit(sys, null, luckMod) }) : [];
    actions.push(...fists);
    // The other XCC classes' own: a Hottie's round defending, a Jammer's Disrespect, a Gnome's Draw Agro, an Athlete's
    // wrestling.
    // (A class's own: what "magic and specialties" means, with spells.)
    const own = list => list.map(a => ({ ...a, special: true }));
    if ( pc && kind.hottie ) actions.push(...own(notInTheFace(actor)));
    if ( pc && kind.jammer ) actions.push(...own(disrespect(actor)));
    if ( pc && kind.gnome ) actions.push(...own(drawAgro(actor)));
    if ( pc && kind.athlete ) actions.push(...own(wrestling(actor, { firstDie, crit: await this.#crit(sys, null, luckMod) })));
    if ( pc && kind.jammer ) actions.push(...own(lionize(actor, await this.#tables.lionize())));
    if ( pc && kind.halfOrc ) actions.push(...wildAttacks(actor, actions, firstDie));
    if ( fists.length ) actions.splice(actions.indexOf(fists[0]), fists.length, ...own(fists));
    // What anyone can try besides a blow (moves.js): Help, Grapple (an Athlete wrestles instead), Hide.
    if ( pc ) {
      const str = Number(sys.abilities?.str?.mod) || 0;
      const agl = Number(sys.abilities?.agl?.mod) || 0;
      actions.push(helpAction(actor.id));
      if ( !kind.athlete ) actions.push(grappleAction(actor.id, flatOf(sys.details?.attackBonus) + Math.max(str, agl)));
      const skill = kind.thief ? sys.skills?.hideInShadows?.value : kind.halfling ? sys.skills?.sneakAndHide?.value : null;
      const trained = skill !== null && skill !== undefined && String(skill).trim() !== "";
      actions.push(hideAction(actor.id, { mod: (trained ? flatOf(skill) : 0) + agl, trained, label: game.i18n.localize(kind.halfling && !kind.thief ? "DCC.SneakAndHide" : "DCC.HideInShadows") }));
    }
    actions.push(...thrownActions(actor));
    actions.push(...await this.#spells(actor, { pc, kind, level, dice, line }));
    if ( pc && kind.cleric ) actions.push(...await this.#clericSkills(actor, dice));
    return { actions, shieldBash, freeAttack: fists.some(a => a.economy === "bonus") };
  }

  async #weaponAction(actor, w, { pc, firstDie, luckMod, line, deeds, kind }) {
    const s = w.system;
    const toHit = String(s.toHit ?? "+0");
    const deedDie = deeds ? deedOf(toHit) : null;
    let formula = String(s.damage ?? "");
    // Some monster weapons keep their damage in the description ("1d10+5") with "0" for the formula.
    if ( !/\d*d\d+/.test(formula) && !(flatOf(formula) > 0) ) {
      const said = plain(s.description?.value ?? "").match(/\d*d\d+(?:\s*[+-]\s*\d+(?!\s*d))?/)?.[0];
      if ( said ) formula = said;
    }
    // The deed die (and @ab, which stands for it) rolls with the attack: the engine adds the same roll to the damage.
    if ( deedDie ) formula = formula.replace(new RegExp(`[+-]\\s*\\d*d${deedDie}(?!\\d)`, "i"), "");
    formula = formula.replace(/[+-]?\s*@ab\b/gi, "");
    try {
      formula = Roll.replaceFormulaData(formula, actor.getRollData(), { missing: "0" });
    } catch ( err ) { /* left as it is */ }
    const damage = harmOf(formula, w.name);
    if ( !damage.length ) return null;
    const die = actionDice(s.actionDie)[0];
    const rangeFeet = feet(s.range);
    const ranged = !s.melee;
    const critNatural = line.critNatural;
    const critRange = Number(s.critRange) || 20;
    const action = {
      id: `${actor.id}.${w.id}`,
      itemId: w.id,
      name: w.name,
      kind: "strike",
      cost: 1,
      bonus: flatOf(toHit),
      melee: !ranged,
      // (Thrown, the weapon flies itself; a bow, a crossbow, a sling sends a shot: the story tells which.)
      thrown: ranged && !!s.thrown,
      reach: ranged ? undefined : 5,
      range: ranged || s.thrown ? { increment: rangeFeet ?? 30 } : null,
      damage,
      die: die && die !== firstDie ? die : undefined,
      critOn: critNatural ? critOnFor(critNatural, die || firstDie) : critOnAt(critRange, die || firstDie),
      fumbleOn: Number(s.fumbleRange) > 1 ? Number(s.fumbleRange) : undefined,
      deedDie: deedDie ?? undefined,
      crit: await this.#crit(actor.system, w, pc ? luckMod : 0),
      // (A weapon the system marks as dealing subdual damage: a blow that knocks out.)
      subdual: !!s.subdual || undefined,
      // (A bite, claws, a slam: no weapon in hand.)
      ...naturalOf(w.name, worthOf(w))
    };
    // (A weapon with its own fumble table, dcc 0.70.76: its rows, on the character's fumble die and Luck. A name that
    // matches no table is ignored, as the system does. Core API 41.)
    const fumbleRows = pc ? await this.#tables.fumbleNamed(s.config?.fumbleTableOverride) : null;
    if ( fumbleRows?.length ) action.fumbleTable = { rows: fumbleRows };
    // (A monster's weapon: what its stat line's attack of that name carries, "plus poison (DC 12 Fort or death)"; with
    // none, an opposed check its entry ties to it, #rider.)
    const said = !pc ? line.attacks.find(a => a.rider && sameAttack(a.name, w.name)) ?? line.attacks.find(a => sameAttack(a.name, w.name)) : null;
    if ( said ) {
      const rider = await this.#rider(actor.system, said);
      if ( rider.effects.length ) action.effects = rider.effects;
      if ( rider.damage.length ) action.damage = [...action.damage, ...rider.damage];
    }
    // (Magic, or silver, for a creature only those harm: the weapon's own bonus or its name.)
    if ( flatOf(s.attackBonusWeapon) > 0 || saysWord("Magic", w.name) ) action.magical = true;
    if ( saysWord("Silver", w.name) ) action.materials = ["silver"];
    // A thief striking a foe who can't defend itself: the backstab (its bonus, and a far worse wound).
    if ( pc && kind.thief && s.melee ) {
      const type = damage[0].type;
      const extra = s.backstabDamage ? parseFormula(String(s.backstabDamage), type) : null;
      const bonus = flatOf(actor.system.class?.backstab);
      const parts = [];
      if ( extra && (extra.dice.length || extra.flat) ) parts.push(extra);
      if ( bonus > 0 ) parts.push(part([], Math.round(bonus / 2), type)); // its to-hit bonus, as the hits it makes
      // (Harm with no look of its own: told as how it came, not as more of the blow.)
      if ( parts.length ) action.bonusDamage = [{ id: "backstab", when: "exposed", parts: parts.map(p => ({ ...p, category: "precision" })) }];
    }
    return action;
  }

  /** A crit table: the weapon's or the creature's, from the world's books; else the crit die as extra damage. */
  async #crit(sys, weapon, mod) {
    // (Its Active Effects' adjustment besides: the Warrior's Arm augur's, sys 0.70.74.)
    mod += Number(sys.attributes?.critical?.otherMod) || 0;
    const id = String(weapon?.system?.critTable || sys.attributes?.critical?.table || "M").trim();
    const dieText = String(weapon?.system?.critDie || sys.attributes?.critical?.die || "1d4");
    const die = parseFormula(dieText);
    const rows = await this.#tables.crit(id);
    if ( rows?.length ) return { die, mod, rows, table: id };
    return { die, mod: 0, rows: [{ lo: -Infinity, hi: Infinity, damage: [{ ...die, type: "untyped" }] }], table: id, guessed: true };
  }

  /** Spells it knows (and hasn't lost today), cast with a spell check. */
  async #spells(actor, caster) {
    const out = [];
    const spells = actor.itemTypes?.spell ?? actor.items.filter(i => i.type === "spell");
    for ( const item of spells ) {
      if ( item.system.lost ) continue;
      const action = await this.#spell(actor, item, caster);
      if ( action ) out.push(action);
    }
    if ( out.length ) await this.#duelTables();
    return out;
  }

  /** The book's spell duel tables, read once a session for the rules (duel.js); none without the book. */
  #duelRead = null;
  #duelTables() {
    this.#duelRead ??= (async () => {
      const words = await reading();
      setDuelTables(duelTablesFrom(await this.#tables.duel(words?.duel?.tables), words));
    })().catch(err => console.warn("fast-fighting-dcc | couldn't read the spell duel tables", err));
    return this.#duelRead;
  }

  /** One spell as an action, from its results table (spells.js spellAction); null where it can't be read or does nothing. */
  async #spell(actor, item, { pc, kind, level, dice, line }) {
    const sys = actor.system;
    const book = await this.#tables.spell(item);
    if ( !book?.rows?.length ) return null;
    const check = item.system.spellCheck ?? {};
    let mod = flatOf(check.value) + flatOf(check.penalty) + flatOf(check.otherBonus);
    // A monster's sheet often keeps the default; its stat line says what it really casts at.
    if ( !pc && Number.isFinite(line.spellCheck) && (Number(sys.class?.spellCheck) || 1) === 1 ) mod = line.spellCheck;
    const action = spellAction({
      id: `${actor.id}.${item.id}`, name: item.name, level: Number(item.system.level || book.level) || 1, rows: book.rows, mod,
      faces: actionDice(check.die)[0] ?? dice[0] ?? 20,
      // A cleric casts as a cleric whatever the item was left at (a stat-block importer leaves the default).
      mode: kind?.cleric ? "cleric" : (book.mode ?? item.system.config?.castingMode ?? "wizard"),
      disapproval: sys.class?.disapproval, monster: !pc, casterLevel: level,
      save: item.system.save || book.save || "", rangeText: item.system.range || book.range || ""
    });
    return action ? { ...action, itemId: item.id, spell: true } : null;
  }

  /** A cleric's Lay on Hands and Turn Unholy, from their tables (or rough versions without them). */
  async #clericSkills(actor, dice) {
    const sys = actor.system;
    const faces = dice[0] ?? 20;
    const disapproval = sys.class?.disapproval ?? 1;
    const lay = layOnHandsAction({ id: `${actor.id}.layOnHands`, name: game.i18n.localize("FFDCC.LayOnHands"), rows: await this.#tables.layOnHands(), mod: flatOf(sys.skills?.layOnHands?.value ?? sys.class?.spellCheck), faces, disapproval });
    const turn = turnUnholyAction({ id: `${actor.id}.turnUnholy`, name: game.i18n.localize("FFDCC.TurnUnholy"), rows: await this.#tables.turnUnholy(), mod: flatOf(sys.skills?.turnUnholy?.value ?? sys.class?.spellCheck), faces, disapproval });
    return [lay, turn];
  }

  /* -------------------------------------------- */

  #leadershipEntry(actor, id, level, kind) {
    return { id, name: actor.name, level, personality: Number(actor.system.abilities?.per?.mod) || 0, cleric: !!kind?.cleric };
  }

  /** What a character's system says for setting it up by itself (auto.js): its class sheet, alignment, stat line. */
  #facts(actor) {
    const sys = actor.system ?? {};
    const pc = actor.type === "Player";
    const line = statLine(sys.details?.notes?.value ?? "");
    const derived = this.deriveTraits(actor, { line });
    return {
      cls: pc ? this.#classOf(actor) : null,
      alignment: String(sys.details?.alignment ?? "").toLowerCase()[0] ?? null,
      undead: !!line.undead, unholy: !!line.unholy, mindless: !!derived.flags?.mindless, beast: !!derived.flags?.beast
    };
  }

  /** The playstyles DCC says fit it (auto.js). */
  playstyleHints(actor) {
    return dccHints(this.#facts(actor));
  }

  /**
   * Its own answers to the tactics questions, and what it offers and expects (auto.js dccTactics), from what its sheet
   * and its CombatantSpec say: its class and level, the weapons it fights with and those its class sheet marks, a
   * deed die, its occupation, its Luck; a creature's stat line, Will, flight and pack tactics.
   */
  tacticHints(actor, spec) {
    return dccTactics(this.#tacticFacts(actor, spec));
  }

  /** What dccTactics reads (see there). */
  #tacticFacts(actor, spec = null) {
    const sys = actor.system ?? {};
    const pc = actor.type === "Player";
    const facts = this.#facts(actor);
    const line = statLine(sys.details?.notes?.value ?? "");
    const actions = spec?.actions ?? [];
    const own = id => (actions.some(a => a.id === id) ? id : null);
    const c = sys.class ?? {};
    // The weapons its class sheet marks as its own: a warrior's lucky weapon; XCC's deed weapon (a Hottie's One Move),
    // a Jammer's chosen weapon, a Messenger's favored weapon.
    const marks = { lucky: weaponKey(c.luckyWeapon), deed: c.oneMove === "deed" ? weaponKey(c.deedWeapon) : "", chosen: weaponKey(c.chosenWeapon), favored: weaponKey(c.favoredWeapon) };
    const weapons = (actor.itemTypes?.weapon ?? actor.items?.filter?.(i => i.type === "weapon") ?? [])
      .filter(w => w.system?.equipped !== false && own(`${actor.id}.${w.id}`))
      .map(w => ({
        id: `${actor.id}.${w.id}`, name: w.name, trained: w.system?.trained !== false,
        mark: Object.keys(marks).find(k => marks[k] && marks[k] === weaponKey(w.name)) ?? null
      }));
    const spells = actor.itemTypes?.spell ?? actor.items?.filter?.(i => i.type === "spell") ?? [];
    const level = Number(spec?.level ?? (pc ? sys.details?.level?.value : hitDice(sys.attributes?.hitDice?.value).level)) || 0;
    const luck = sys.abilities?.lck?.value;
    return {
      ...facts,
      pc,
      level,
      luck: pc && luck !== undefined && luck !== null && String(luck).trim() !== "" ? Number(luck) : undefined,
      weapons,
      twoWeapons: own(`${actor.id}.two-weapons`),
      fists: own(`${actor.id}.fists`),
      occupation: textOf(sys.details?.occupation),
      deedDie: pc && !!deedOf(sys.details?.attackBonus),
      construct: !!line.construct,
      fearless: !!line.fearless,
      noMorale: !pc && !!sys.config?.moraleImmune,
      casts: actions.some(a => a.casting || a.spell) || spells.length > 0 || !!line.spellcasting,
      flies: (Number(spec?.speeds?.fly) || feet(sys.attributes?.speed?.fly) || line.fly || 0) > 0,
      pack: !!(spec?.flags?.packTactics || line.pack),
      will: spec?.defenses?.wil ?? flatOf(sys.saves?.wil?.value),
      names: {
        cls: pc ? this.#className(actor, facts.cls) : null,
        alignment: word(CONFIG.DCC?.alignments?.[facts.alignment]),
        will: word(CONFIG.DCC?.saves?.wil),
        luck: word(CONFIG.DCC?.abilities?.lck),
        scroll: word("DCC.CastSpellFromScroll"),
        poison: word("DCC.HandlePoison"),
        lucky: word("DCC.LuckyWeapon"),
        deed: word("XCC.DungeonHottie.DeedWeapon"),
        chosen: word("XCC.Jammer.ChosenWeapon"),
        favored: word("XCC.Messenger.FavoredWeapon"),
        trained: word("DCC.WeaponPropertiesTrained"),
        twoWeapons: word("DCC.TwoWeaponFighting"),
        deeds: word("DCC.MightyDeedsOfArms"),
        layOnHands: (facts.cls === "messenger" ? word("XCC.Messenger.LayOnHands") : null) ?? word("DCC.LayOnHands")
      }
    };
  }

  /**
   * Its biography, for its keywords. What's said of the character itself, in full: its occupation and title (XCC's
   * casting), the sign it was born under, a wizard's corruption; a creature's notes (its stat line and description).
   * A player character's notes and XCC's rewards notes are its story, with others in it: a little. Never its patron,
   * god, contacts or entourage: those are others. DCC keeps no dislikes.
   */
  biography(actor) {
    const sys = actor.system ?? {};
    const d = sys.details ?? {};
    const pc = actor.type === "Player";
    const notes = plainText(d.notes?.value);
    const corruption = typeof sys.class?.corruption === "string" ? plainText(sys.class.corruption) : "";
    const about = [textOf(d.occupation), textOf(d.title), textOf(d.casting), String(d.birthAugur ?? "").replace(/\s*\(.*$/, "").trim(), corruption, pc ? "" : notes];
    const story = [pc ? notes : "", plainText(d.xccnotes)];
    const join = list => list.filter(Boolean).join(". ");
    return { about: join(about), story: join(story), against: "" };
  }

  deriveTraits(actor, { line = null, casts = false, level = null } = {}) {
    const sys = actor.system;
    const read = line ?? statLine(sys.details?.notes?.value ?? "");
    const hd = hitDice(sys.attributes?.hitDice?.value);
    const pc = actor.type === "Player";
    const intScore = Number(sys.abilities?.int?.value);
    const alignment = String(sys.details?.alignment ?? "n").toLowerCase()[0];
    // (It casts: spells the tables can read, or any spell it has.)
    const spells = actor.itemTypes?.spell ?? actor.items?.filter?.(i => i.type === "spell") ?? [];
    const cls = pc ? this.#classOf(actor) : null;
    return deriveDccTraits({
      pc,
      level: level ?? (pc ? Number(sys.details?.level?.value) || 0 : hd.level),
      alignment,
      will: flatOf(sys.saves?.wil?.value),
      mods: Object.fromEntries(ABILITIES.map(k => [k, Number(sys.abilities?.[k]?.mod) || 0])),
      int: pc ? undefined : intScore,
      kind: kindOf(actor),
      name: actor.name,
      notes: plain(sys.details?.notes?.value ?? ""),
      undead: !!read.undead,
      unholy: !!read.unholy,
      construct: !!read.construct,
      fearImmune: !!read.fearless,
      // (The judge's mark on its sheet: it never checks morale. dcc 0.70.77.)
      noMorale: !pc && !!sys.config?.moraleImmune,
      pack: !!read.pack,
      immune: read.immune ?? [],
      casts: casts || spells.length > 0,
      ...(pc ? {
        cls,
        hp: Number(sys.attributes?.hp?.max) || 0,
        hitDie: hd.faces,
        augur: this.#augurOf(actor),
        deedDie: !!deedOf(sys.details?.attackBonus),
        inParty: inPartyOf(actor)
      } : {}),
      names: {
        abilities: Object.fromEntries(ABILITIES.map(k => [k, word(CONFIG.DCC?.abilities?.[k]) ?? k])),
        will: word(CONFIG.DCC?.saves?.wil),
        hp: word("DCC.HitPoints"),
        alignment: word(CONFIG.DCC?.alignments?.[alignment]),
        cls: pc ? this.#className(actor, cls) : null
      }
    });
  }

  detectLeaders(specs) {
    return rankDccLeaders(specs.map(s => s.leadership).filter(Boolean));
  }

  /** The kinds of thing a character can ask for in a standoff: DCC's item types, in its own words (it has no materials or rarities). */
  itemCatalog() {
    return {
      categories: GOODS.filter(k => CONFIG.Item.typeLabels?.[k]).map(key => ({ key, label: game.i18n.localize(CONFIG.Item.typeLabels[key]) })),
      materials: [],
      rarities: []
    };
  }

  /** DCC's words for armor class and hit points: the helper's own (the system has only the long forms). */
  term(key) {
    return key === "ac" ? t("Ac") : key === "hp" ? t("Hp") : null;
  }

  resourceLabel(key) {
    if ( key === "luck" ) return game.i18n.localize("FFDCC.Luck");
    if ( key === "spellburn" ) return game.i18n.localize("FFDCC.Spellburn");
    return null;
  }

  get supportsLive() {
    return true;
  }

  /**
   * A token's sheet mid-fight (the core's readLiveState): only what a turn changes, read straight off the actor, not a
   * whole CombatantSpec (its crit, fumble and spell tables, its augur) for every creature every turn. Its resources are
   * the ones the engine counts (context.unit), each read as toCombatantSpec reads it.
   */
  async readLiveState(tokenDoc, context = {}) {
    const actor = tokenDoc.actor;
    if ( !context.unit?.resources ) return super.readLiveState(tokenDoc, context);
    if ( !this.canHandle(actor) ) return null;
    const sys = actor.system;
    const hp = sys.attributes?.hp ?? {};
    const value = Number(hp.value) || 0;
    // (Monsters and anyone at 0-level die at 0: the spec's diesAtZero, a monster's. One subdued, knocked out by a blunt or
    // subduing blow, lies unconscious at 0 as DCC has it, until something hits it again.)
    const statuses = statusesOf(actor);
    const dead = statuses.has("dead") || (value <= 0 && actor.type !== "Player" && !statuses.has("unconscious"));
    const resources = {};
    for ( const key of Object.keys(context.unit.resources) ) {
      const n = this.#resourceLeft(actor, key);
      if ( n !== undefined ) resources[key] = n;
    }
    return {
      hp: value, temp: Number(hp.temp) || 0, maxHp: Number(hp.max) || 1, dying: 0, wounded: 0, doomed: 0,
      status: dead ? "dead" : value > 0 ? "standing" : "down",
      conditions: conditionsOf(actor), persistent: [], resources
    };
  }

  /** What's left of one of its resources (a key toCombatantSpec gave it), or undefined for one it doesn't know. */
  #resourceLeft(actor, key) {
    const sys = actor.system;
    if ( key === "luck" ) return Number(sys.abilities?.lck?.value) || 0;
    if ( key === "spellburn" ) return burnable(sys.abilities);
    if ( key === "fleeting" ) return fleetingOf(actor)?.points ?? 0;
    if ( key.startsWith("item:") ) return Math.max(0, Number(actor.items.get(key.slice(5))?.system?.quantity) || 0);
    return undefined;
  }

  /**
   * Its reactions, for its player to say always / ask / never: DCC's one, the free attack at a foe withdrawing from a
   * melee, by DCC's name for it, for one with a melee attack (an XCC Brawler's Toughness is always on: no choice).
   */
  reactionsOf(spec) {
    const out = (spec?.reactions ?? []).filter(r => !r.passive).map(r => ({ id: r.id, label: r.label ?? r.name ?? r.id }));
    if ( (spec?.actions ?? []).some(a => a.kind === "strike" && a.melee) ) out.push({ id: "opportunity", label: t("FreeAttack") });
    return out;
  }

  /** A live battle: one turn's changes (commit.js commitDccChanges). */
  async commitChanges(tokenDoc, spec, changes, final, options) {
    return commitDccChanges(tokenDoc, spec, changes, final, options);
  }

  /**
   * The conditions a dcc sheet carries: those written as the system's statuses and read back as the same (commit.js
   * SHEET_STATUSES), where the token palette has the status. What a status only brings along (incapacitated,
   * immobilized), and what DCC has no status for (turned, hidden ...), the core keeps.
   */
  sheetCarries(key) {
    return !!statusFor(key);
  }

  /** A condition's name: its status's, as the system has it (Restrained for held); else this module's word for one of DCC's own. */
  conditionLabel(key) {
    const name = statusName(key);
    if ( name ) return name;
    // (The core has words for its own.)
    return hasWords(`FFDCC.Cond.${key}`) && !super.conditionChoices().some(c => c.key === key) ? t(`Cond.${key}`) : null;
  }

  /**
   * DCC's conditions, those its sheets carry (on or off: none is counted), then the core's: but not its restrained,
   * which in DCC is held (a status, Restrained, that keeps one still).
   */
  conditionChoices() {
    return [...sheetConditions().map(key => ({ key })), ...super.conditionChoices().filter(c => c.key !== "restrained")];
  }

  /** With the dcc system's Death Clock on, it counts a dying character's rounds itself. */
  liveOwnership() {
    return { recovery: deathClockOn() };
  }

  /**
   * Core API 40. The dcc system's own cards as rounds go: its Death Clock's (system-cards.js), taken with their
   * character's turn, so Rewind takes them back.
   */
  systemTurnCard(message) {
    return deathClockCard(message);
  }

  /** A player's turn, read from the dcc system's cards (read-turn.js). */
  readTurn(messages, context) {
    return readDccTurn(messages, context);
  }

  /**
   * API 19. A card's damage, as the dcc system marks it (read-turn.js readDccDamage): an attack's, a stray shot's, a
   * Roll Damage button's or inline damage roll's (at its attack's target), or a roll typed healing.
   */
  damageCard(message, { ids = {} } = {}) {
    const scene = game.scenes?.get?.(message?.speaker?.scene) ?? globalThis.canvas?.scene ?? null;
    return readDccDamage(message, { ids, messages: game.messages?.contents ?? [], scene });
  }

  /**
   * API 19. A card's damage applied the dcc system's way (commit.js applyDccDamage), with its undo records. In a turn
   * FastFighting plays (a strike's card, a spell's), `amount` is the engine's sum for this target, after what its stat
   * line says it takes none, half or double of, and its share of a save's: dealt as it is, since the dcc system's
   * applyDamage counts no resistances.
   */
  async applyDamageCard(message, token, { multiplier = 1, amount = null } = {}) {
    return applyDccDamage(message, token, { multiplier, amount });
  }

  /**
   * API 20. The engine's own damage or healing roll shown as the dcc system's Damage card, the engine's dice in it, for
   * FastFighting to apply (table-cards.js); anything else, the core's plain roll.
   */
  async showTableRoll(roll, options) {
    return showDccTableRoll(roll, options);
  }

  /**
   * API 21. A card of FastFighting's own it won't apply after all, the table settling it (a player's character's heal or
   * damage at another, Apply players' damage off): its marks off (cards.js), so the system's Apply entries are back.
   */
  async leaveToTable(message) {
    await unmarkRolled(message);
  }

  /** API 19. The dcc system's Auto-apply damage, by its name, while it's on (commit.js systemAppliesDamage). */
  appliesPlayerDamage() {
    return systemAppliesDamage();
  }

  /**
   * API 19. A strike rolled the dcc system's way, its card in the chat (strike-roll.js rollDccStrike): the weapon's attack
   * at its target, and a hit's damage as rolled; null where the strike isn't a weapon on the sheet.
   */
  async rollStrike(token, options = {}) {
    return rollDccStrike(token, options);
  }

  /** API 19. A save rolled the dcc system's way, its card in the chat (check-roll.js rollDccSave): Fortitude, Reflex or Will. */
  async rollSave(token, options = {}) {
    return rollDccSave(token, options);
  }

  /**
   * API 19. A check rolled the dcc system's way, its card in the chat (check-roll.js rollDccCheck): a spell check, a
   * cleric's Lay on Hands or Turn Unholy, Personality for words, a thief's, halfling's or Acrobat's skill; null where
   * the system has no roll for it. A character's class says which skills it has (as for its spec).
   */
  async rollCheck(token, options = {}) {
    const actor = token?.actor;
    const kind = actor?.type === "Player" ? archetype(this.#classOf(actor)) : {};
    return rollDccCheck(token, { ...options, kind });
  }

  // (No useAction: the actions it's asked for here are spells, Lay on Hands, Help and XCC's Not in the Face. A spell or
  // Lay on Hands shows on its check's results card (rollCheck); the dcc system has no card for Help or for an item that
  // rolls nothing, and Not in the Face is a toggle on the XCC sheet. A monster's breath weapon is a weapon on its sheet,
  // struck with its own attack card, or words in its stat line. Offered, it would only stop a turn to say so.)

  /**
   * API 19. A spell's damage, at the result its check reached, rolled the dcc system's way once for all it catches, its
   * Damage card in the chat (damage-roll.js rollDccDamage); null for anything else (the engine's dice). The result as
   * the core hands it over (its spell action's tier: the damage and count #spell read), else read again from its table.
   */
  async rollDamage(token, { action, secret = false } = {}) {
    const actor = token?.actor;
    const at = spellTier(actor, action);
    const item = at ? actor.items?.get?.(at.itemId) : null;
    if ( item?.type !== "spell" ) return null;
    const built = action.spell && action.itemId === item.id && Array.isArray(action.damage);
    const tier = built ? action : (await this.#spell(actor, item, this.#caster(actor)))?.tiers?.[at.tier];
    if ( !tier?.damage?.length ) return null;
    return rollDccDamage(token, { name: item.name, damage: tier.damage, repeat: tier.repeat, secret });
  }

  describeOutcome(spec, final) {
    return describeDccOutcome(spec, final);
  }

  /* -------------------------------------------- */
  /*  Deals, piles and money (API 26-27: goods.js) */
  /* -------------------------------------------- */

  /**
   * Hand over what a creature gave up (talked out of it, robbed of it, a deal: the core's concession): coins (with change
   * made), or a thing, as many as it says, from the giver to the receiver (none: gone). Undo records for both sides.
   */
  async commitConcession(giverDoc, receiverDoc, concession) {
    const taken = await takeDccGoods(giverDoc, [concession]);
    return [...taken.records, ...(receiverDoc?.actor ? await putDccGoods(receiverDoc, taken.goods) : [])];
  }

  /** API 36: the flags Rewind puts back besides the dcc system's and FastFighting's: XCC's (a crawler's Mojo). */
  get rewindFlagScopes() {
    return ["xcc"];
  }

  /** The loot settings apply: the fallen leave what they carry (the core's piles). */
  get supportsLoot() {
    return true;
  }

  async takeGoods(tokenDoc, goods) {
    return takeDccGoods(tokenDoc, goods);
  }

  async putGoods(tokenDoc, goods) {
    return putDccGoods(tokenDoc, goods);
  }

  async goodsOf(tokenDoc) {
    return dccGoodsOf(tokenDoc);
  }

  /** A pile on the ground: an NPC that is only a pile, DCC having no loot actor. */
  async dropValuables(scene, at, goods, options) {
    return dropDccValuables(scene, at, goods, options);
  }

  pileContents(tokenDoc) {
    return dccPileContents(tokenDoc);
  }

  /** DCC's main coin, the one prices are said in: gold (a team's purse in the planner). */
  mainCoin() {
    return { key: "gp", label: t("Coin.gp"), value: coinValues().gp ?? 100 };
  }

  /** Its checks, for a player's deal: Personality, Strength, and its sheet's skills. */
  skillsOf(actor) {
    return dccSkillsOf(actor);
  }

  /** What a character could hand over in a deal. */
  giveables(actor) {
    return dccGiveables(actor);
  }

  /** DCC's own party (its Party sheets, their members a flag on each): on the Friendly Team (core API 29). */
  partyMembers() {
    const parties = game.actors?.filter?.(a => a.type === "Party") ?? [];
    return parties.flatMap(p => [p.getFlag?.("dcc", "partyMembers") ?? []].flat().map(m => m?.id)).filter(Boolean);
  }

  /* -------------------------------------------- */
  /*  Food (API 27: food.js)                      */
  /* -------------------------------------------- */

  /** What it eats, and how likely it comes to a fight hungry. */
  appetite(actor, spec) {
    return dccAppetite(actor, spec);
  }

  /** What its body leaves when it dies. */
  meatFor(actor, spec) {
    return dccMeatFor(actor, spec);
  }

  /** Whether a thing can be eaten. */
  isFood(item) {
    return dccIsFood(item);
  }

  /**
   * The core's settings as DCC has them (API 28): fights are short and deadly, a stalemate after 4 to 12 rounds (10 at
   * first); and the Lore-Collector's advantage after an Intelligence check, 2.25× at first (it takes the turn, though
   * deed dice and Luck already swing a fight hard), in this module's words for it.
   */
  settingDefaults() {
    return {
      maxRounds: { min: 4, max: 12, default: 10 },
      loreBoost: { default: 2.25, name: "FFDCC.Settings.loreBoost.Name", hint: "FFDCC.Settings.loreBoost.Hint" }
    };
  }
}
