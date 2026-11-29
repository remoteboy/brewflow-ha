/**
 * A brew plan: the brew-day steps and the fermentation stages for one recipe.
 *
 * This first one is written out by hand from the running order for the
 * Pre-Prohibition Porter (claude/pre-prohibition-porter-brew-day.md in the
 * Homebrewing project). Later plans can be generated from a Brewfather batch
 * plus a saved "my process" template.
 */

export type Kind = 'task' | 'add' | 'read' | 'wait';
export type Phase = 'prep' | 'mash' | 'boil' | 'trans' | 'pitch';

/** Brewfather batch fields the integration can write (v2 PATCH /batches/:id). */
export type BrewfatherField =
  | 'measuredMashPh'
  | 'measuredBoilSize'
  | 'measuredPreBoilGravity'
  | 'measuredPostBoilGravity'
  | 'measuredKettleSize'
  | 'measuredOg'
  | 'measuredBatchSize'
  | 'measuredFg';

export interface Reading {
  label: string;
  /** Planned value, as text so it keeps its precision ("1.052", "15.96"). */
  plan?: string;
  unit?: string;
  field?: BrewfatherField;
}

export interface Step {
  id: string;
  phase: Phase;
  kind: Kind;
  /** The one big thing on the Now panel. */
  hero: string;
  title?: string;
  sub: string;
  /** Due this many minutes after another step was marked done. */
  due?: { after: string; minutes: number };
  /** Text for the phone alert sent when the step falls due. */
  alert?: string;
  reading?: Reading;
  /** Side effects when the step is marked done. */
  action?: 'seal' | 'pitch';
  /**
   * A BrewZilla temperature to watch for: a number, or 'target' for the
   * BrewZilla's own set point. When it's reached the page says so.
   */
  reach?: { temp: number | 'target'; text: string };
  /** What the BrewZilla should read during this step (test mode only). */
  simTemp?: number;
}

export interface Timer {
  id: string;
  label: string;
  /** Starts when this step is marked done… */
  from: string;
  /** …and stops showing once this one is. */
  until: string;
  minutes: number;
}

export interface FermStage {
  name: string;
  /** Inkbird set point, °C. */
  temp: number;
  /** How the temperature shows in the plan ("→ 17°" for a ramp). */
  display: string;
  detail: string;
  /** Auto stages move on by themselves after `hours`; the others wait for you. */
  auto: boolean;
  hours?: number;
  rule: string;
  when: string;
  /** What the Now panel says while this stage runs. */
  now: string;
  reading?: Reading;
}

export interface Plan {
  id: string;
  name: string;
  meta: string;
  steps: Step[];
  timers: Timer[];
  ferment: FermStage[];
}

const FG_READING: Reading = { label: 'FG', plan: '1.011', field: 'measuredFg' };

export const PORTER: Plan = {
  id: 'pre-prohibition-porter-2026-11-29',
  name: 'Pre-Prohibition Porter',
  meta: 'All grain · 10 L · OG 1.052 · FG 1.011 · 5.4% · 26 IBU · W-34/70, pressure fermented',
  timers: [
    { id: 'mash', label: 'Mash', from: 'doughin', until: 'mashout', minutes: 60 },
    { id: 'mashout', label: 'Mash out', from: 'mashout', until: 'sparge', minutes: 10 },
    { id: 'boil', label: 'Boil', from: 'hop60', until: 'flameout', minutes: 60 },
  ],
  steps: [
    // Get ready (moved to the morning: nothing was done on Saturday)
    { id: 'ro', phase: 'prep', kind: 'task', hero: '20 L', title: 'RO water', sub: 'About 20 L: 10.39 L for the mash, 7.4 L for the sparge, a little spare. Start it first, it takes the longest.' },
    { id: 'mill', phase: 'prep', kind: 'task', hero: '2.025 kg', title: 'Mill the malt', sub: '1.875 kg Irish ale malt, 75 g black, 75 g chocolate. The 440 g of flaked maize goes in unmilled.' },
    { id: 'salts', phase: 'prep', kind: 'task', hero: 'Salts', title: 'Two cups', sub: 'Mash: 0.7 g gypsum, 1.75 g CaCl2, 0.41 g Epsom. Sparge: 0.5 g gypsum, 1.25 g CaCl2, 0.29 g Epsom.' },
    { id: 'hops', phase: 'prep', kind: 'task', hero: '15 g', title: 'Weigh the hops', sub: 'Northern Brewer: 9 g in a bag marked 60, 6 g in one marked 25.' },
    { id: 'kit', phase: 'prep', kind: 'task', hero: 'Kit check', sub: 'Calibrate the pH meter, check the refractometer and hydrometer. W-34/70 in the fridge and in date.' },
    { id: 'clean', phase: 'prep', kind: 'task', hero: 'Clean', title: 'FermZilla, chiller, hoses', sub: 'Then check the CO2 bottle and clear space in the fermentation chamber.' },

    // Mash and sparge
    { id: 'strike', phase: 'mash', kind: 'task', hero: 'Strike', title: 'for a 66° rest', sub: '10.39 L of RO in the BrewZilla, mash salts stirred in. Heat to the strike temperature Brewfather gives.', reach: { temp: 'target', text: 'Strike temperature reached' }, simTemp: 70.2 },
    { id: 'spargewater', phase: 'mash', kind: 'task', hero: '7.4 L', title: 'Sparge water', sub: 'RO with the sparge salts, heated to 75–76°.', simTemp: 70.4 },
    { id: 'doughin', phase: 'mash', kind: 'task', hero: 'Dough in', title: '66° for 60 min', sub: 'At strike temperature: grain in, start the recirculation, hold 66°. Marking this done starts the mash timer.', reach: { temp: 'target', text: 'At strike temperature' }, simTemp: 70.4 },
    { id: 'ph', phase: 'mash', kind: 'read', hero: 'Mash pH', sub: 'A cooled sample, 10–15 min in. Anywhere from 5.4 to 5.6 is fine.', due: { after: 'doughin', minutes: 12 }, alert: 'Take the mash pH (cooled sample).', reading: { label: 'Mash pH', plan: '5.52', field: 'measuredMashPh' }, simTemp: 66.1 },
    { id: 'mashout', phase: 'mash', kind: 'task', hero: 'Mash out', title: 'raise to 75°', sub: 'Pump running. Mark this done when it reaches 75°: that starts the 10 minutes.', due: { after: 'doughin', minutes: 60 }, alert: 'Mash done. Raise to 75° for the mash out.', reach: { temp: 75, text: 'At 75°: mark this done to start the 10 minutes' }, simTemp: 75.2 },
    { id: 'sparge', phase: 'mash', kind: 'task', hero: 'Sparge', title: 'at 75–76°', sub: 'Lift the malt pipe and sparge with the 7.4 L.', due: { after: 'mashout', minutes: 10 }, alert: 'Mash out done. Lift the malt pipe and sparge.', simTemp: 75.4 },
    { id: 'preboilvol', phase: 'mash', kind: 'read', hero: 'Pre-boil', title: 'volume', sub: 'Litres in the BrewZilla before the boil.', reading: { label: 'Pre-boil volume', plan: '15.96', unit: 'L', field: 'measuredBoilSize' } },
    { id: 'preboilsg', phase: 'mash', kind: 'read', hero: 'Pre-boil', title: 'gravity', sub: 'A cooled sample from the tap. Compare it with Brewfather’s pre-boil gravity.', reading: { label: 'Pre-boil gravity', field: 'measuredPreBoilGravity' } },

    // Boil
    { id: 'hop60', phase: 'boil', kind: 'add', hero: '9 g', title: 'Northern Brewer', sub: 'At a rolling boil. Marking this done starts the 60 min boil timer.', reach: { temp: 98, text: 'It’s boiling' }, simTemp: 99.4 },
    { id: 'hop25', phase: 'boil', kind: 'add', hero: '6 g', title: 'Northern Brewer', sub: 'The 25 min addition, from the bag marked 25.', due: { after: 'hop60', minutes: 35 }, alert: 'Hops: 6 g Northern Brewer now (25 min left).', simTemp: 99.6 },
    { id: 'sanitise', phase: 'boil', kind: 'task', hero: 'Sanitise', title: 'chiller and FermZilla', sub: 'In the last 10–15 minutes of the boil.', due: { after: 'hop60', minutes: 45 }, alert: '15 min left: sanitise the chiller and the FermZilla.', simTemp: 99.6 },
    { id: 'flameout', phase: 'boil', kind: 'task', hero: 'Flameout', sub: 'Elements off.', due: { after: 'hop60', minutes: 60 }, alert: 'Boil done: flameout.', simTemp: 99.6 },

    // Into the FermZilla
    { id: 'chill', phase: 'trans', kind: 'task', hero: 'Chill', title: 'into the FermZilla', sub: 'Through the counterflow chiller. About 20° is fine: the chamber does the rest overnight.' },
    { id: 'og', phase: 'trans', kind: 'read', hero: 'OG', sub: 'From the FermZilla once it’s mixed.', reading: { label: 'OG', plan: '1.052', field: 'measuredOg' } },
    { id: 'volume', phase: 'trans', kind: 'read', hero: 'Volume', title: 'in the FermZilla', sub: 'Litres in the fermenter.', reading: { label: 'Fermenter volume', plan: '10', unit: 'L', field: 'measuredBatchSize' } },
    { id: 'seal', phase: 'trans', kind: 'task', hero: 'Seal', title: '0.2 bar CO2', sub: 'Seal the FermZilla, 0.2 bar CO2, into the chamber. Marking this done starts the fermentation plan: the Inkbird goes to 12°.', action: 'seal' },

    // Pitch (Monday morning)
    { id: 'pitch', phase: 'pitch', kind: 'task', hero: 'Pitch', title: '1 pack W-34/70', sub: 'Once the wort is at 12°, 6–12 h after sealing. Sprinkle it on dry. Marking this done moves the plan to primary.', action: 'pitch' },
    { id: 'spund', phase: 'pitch', kind: 'task', hero: '0.5 bar', title: 'Spunding valve', sub: 'Set the spunding valve to 0.5 bar.' },
  ],
  ferment: [
    { name: 'Overnight chill', temp: 12, display: '12°', detail: 'Sealed at 0.2 bar CO2', auto: false, rule: 'Pitch once the wort is at 12°, 6–12 h', when: 'Sun night → Mon morning', now: 'Chilling to 12° overnight. Pitch in the morning.' },
    { name: 'Primary', temp: 12, display: '12°', detail: 'Spunding 0.5 bar', auto: false, rule: 'Gravity about 1.020', when: 'About 6 days', now: 'Move on when it’s about 1.020. Drop the FermZilla to 0.2–0.3 bar, then a refractometer sample (Brewfather corrects it).', reading: { label: 'Gravity, primary', plan: '1.020' } },
    { name: 'Ramp up', temp: 14.5, display: '14.5°', detail: 'Halfway to 17° · spunding to 1.0 bar', auto: true, hours: 24, rule: '1 day', when: '1 day', now: 'Set the spunding valve to 1.0 bar. BrewFlow goes to 17° tomorrow.' },
    { name: 'Diacetyl rest', temp: 17, display: '17°', detail: 'Spunding 1.0 bar', auto: false, rule: 'Gravity steady 2 days, about 1.011', when: 'About 5 days', now: 'Move on when the gravity holds for 2 days, around 1.011. Degassed sample, hydrometer at room temperature.', reading: FG_READING },
    { name: 'Cold crash', temp: 9, display: '9°', detail: 'Halfway down · CO2 at 0.55 bar connected', auto: true, hours: 24, rule: '1 day', when: '1 day', now: 'Connect CO2 at 0.55 bar. BrewFlow goes to 1° tomorrow.' },
    { name: 'Cold crash', temp: 1, display: '1°', detail: 'CO2 at 0.55 bar', auto: true, hours: 24, rule: '1 day', when: '1 day', now: 'Down to 1°. Lagering starts tomorrow.' },
    { name: 'Lager', temp: 1, display: '1°', detail: 'CO2 at 0.55 bar', auto: true, hours: 21 * 24, rule: '21 days', when: '21 days', now: 'Dump the yeast from the collection jar first, if it’s fitted. Then nothing until bottling.' },
    { name: 'Bottle', temp: 1, display: '1°', detail: 'Counter-pressure filler', auto: false, rule: 'When you bottle', when: 'From about 4 Jan', now: 'Beer and bottles at 0–2°, FermZilla at 0.3–0.5 bar. Fill spares and check the competition rules.' },
  ],
};

export const PHASES: { id: Phase; name: string; when: string }[] = [
  { id: 'prep', name: 'Get ready', when: 'Sunday morning' },
  { id: 'mash', name: 'Mash and sparge', when: 'Sunday' },
  { id: 'boil', name: 'Boil', when: '60 min' },
  { id: 'trans', name: 'Into the FermZilla', when: 'Sunday afternoon' },
  { id: 'pitch', name: 'Pitch', when: 'Monday morning, at 12°' },
];
