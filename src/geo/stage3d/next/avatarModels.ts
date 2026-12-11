// Avatar model rotation for the live StageNextRenderer.
//
// One source of truth: the renderer builds its female/male rotation and loads
// every avatar from AVATAR_MODEL_URLS, and avatarHair.test.ts reads the same
// lists and URLs to check that every rotated model ships real hair geometry.
//
// char_m2 is left out on purpose: its Wolf3D_Hair node points at a bald scalp
// shell (mesh Wolf3D_Head.001, 408 verts) instead of hair geometry, so it
// renders as a bald head. It is not assignable to AvatarModelKey.

export type AvatarModelKey =
  | 'char_f1'
  | 'char_f2'
  | 'char_f3'
  | 'char_m1'
  | 'char_m3'
  | 'char_male';

export const FEMALE_AVATAR_MODELS = ['char_f1', 'char_f2', 'char_f3'] as const;
export const MALE_AVATAR_MODELS = ['char_m1', 'char_male', 'char_m3'] as const;

// Every avatar GLB the renderer loads: the six rotation models plus the extras
// that it can place without rotating them. The renderer spreads this into
// MODEL_URLS, so a rotation model without a URL is a type error.
export const AVATAR_MODEL_URLS: Record<
  AvatarModelKey | 'char_m2' | 'char_female' | 'char_michelle',
  string
> = {
  char_f1: '/world/models/char_f1.glb',
  char_f2: '/world/models/char_f2.glb',
  char_f3: '/world/models/char_f3.glb',
  char_m1: '/world/models/char_m1.glb',
  char_m2: '/world/models/char_m2.glb',
  char_m3: '/world/models/char_m3.glb',
  char_male: '/world/models/char_male.glb',
  char_female: '/world/models/char_female.glb',
  char_michelle: '/world/models/char_michelle.glb',
};
