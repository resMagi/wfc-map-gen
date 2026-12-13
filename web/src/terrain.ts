// Terrain classes. Must match core/src/terrain.rs.
export const DEEP_WATER = 0;
export const SHALLOW_WATER = 1;
export const BEACH = 2;
export const GRASS = 3;
export const FOREST = 4;
export const HILLS = 5;
export const MOUNTAIN = 6;
export const NUM_CLASSES = 7;

export const CLASS_NAMES = ["Deep water", "Shallow water", "Beach", "Grassland", "Forest", "Hills", "Mountains"];

export const CLASS_COLORS: [number, number, number][] = [
  [62, 104, 135],
  [112, 160, 184],
  [228, 213, 166],
  [176, 196, 128],
  [96, 136, 80],
  [184, 166, 118],
  [138, 124, 110],
];

export const PAPER: [number, number, number] = [240, 231, 208];

const bit = (c: number) => 1 << c;
export const WATER_MASK = bit(DEEP_WATER) | bit(SHALLOW_WATER);
export const LAND_MASK = bit(BEACH) | bit(GRASS) | bit(FOREST) | bit(HILLS) | bit(MOUNTAIN);
export const ALL_MASK = (1 << NUM_CLASSES) - 1;

/** Values of the paint layer the user draws on. */
export const Paint = {
  None: 0,
  Land: 1,
  Water: 2,
  Mountain: 3,
  Forest: 4,
} as const;
export type PaintValue = (typeof Paint)[keyof typeof Paint];

export const PAINT_MASK: Record<number, number> = {
  [Paint.None]: 0,
  [Paint.Land]: LAND_MASK,
  [Paint.Water]: WATER_MASK,
  [Paint.Mountain]: bit(HILLS) | bit(MOUNTAIN),
  [Paint.Forest]: bit(FOREST),
};

export const PAINT_COLORS: Record<number, string> = {
  [Paint.Land]: "rgba(150, 110, 40, 0.45)",
  [Paint.Water]: "rgba(30, 80, 160, 0.40)",
  [Paint.Mountain]: "rgba(90, 60, 50, 0.55)",
  [Paint.Forest]: "rgba(20, 100, 30, 0.50)",
};
