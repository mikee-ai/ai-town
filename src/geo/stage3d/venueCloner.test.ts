import fs from 'node:fs';
import path from 'node:path';
import { MeshBuilder } from './geometry';
import type { VenueBlueprintsManifest } from './realworld';
import type { EmitterAnchor, PointLight3D } from './scenes';
import { buildClonedVenueInterior3D } from './venueCloner';

describe('venueCloner — 282 realistic & unique Carolinas venues', () => {
  const manifestPath = path.resolve(process.cwd(), 'public/realview/blueprints.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as VenueBlueprintsManifest;
  const venues = Object.values(manifest.venues);

  it('builds valid, NaN-free 3D geometry and stations for all non-delegated venues in blueprints.json', () => {
    const delegated = new Set(['church', 'park', 'street', 'attraction', 'home']);
    let builtCount = 0;

    for (const bp of venues) {
      const mb = new MeshBuilder();
      const vb = new MeshBuilder();
      const lights: PointLight3D[] = [];
      const emitters: EmitterAnchor[] = [];
      const res = buildClonedVenueInterior3D(mb, vb, lights, emitters, bp, {
        daylight: 0.7,
        residentIdx: 1,
      });

      if (delegated.has(bp.kind)) {
        expect(res).toBeNull();
        continue;
      }

      expect(res).not.toBeNull();
      builtCount++;
      const mesh = mb.build();
      expect(mesh.vertices.length).toBeGreaterThan(200);
      expect(mesh.indices.length).toBeGreaterThan(100);
      let nonFiniteIdx = -1;
      for (let i = 0; i < mesh.vertices.length; i++) {
        if (!Number.isFinite(mesh.vertices[i])) {
          nonFiniteIdx = i;
          break;
        }
      }
      expect(nonFiniteIdx).toBe(-1);
      expect(res!.stations.length).toBeGreaterThanOrEqual(4);
      expect(lights.length).toBeGreaterThanOrEqual(2);
    }

    expect(builtCount).toBeGreaterThan(200);
  });

  it('differentiates specialized layout variants and same-kind venues', () => {
    const byLayout = new Map<string, number>();
    const variants = [
      'fine_linen',
      'grand_lobby',
      'apothecary_clinic',
      'civic_hall',
      'gallery_plinths',
      'studio_office',
      'artisan_boutique',
      'island_bar',
      'whiskey_mirror_bar',
      'taproom_tanks',
      'boutique_mirror_turf',
      'power_iron_gym',
    ];

    for (const lv of variants) {
      const bp = venues.find((v) => v.interior.layoutVariant === lv && v.kind !== 'church' && v.kind !== 'park');
      expect(bp).toBeDefined();
      const mb = new MeshBuilder();
      const vb = new MeshBuilder();
      const res = buildClonedVenueInterior3D(mb, vb, [], [], bp!, { daylight: 0.4, residentIdx: 0 });
      expect(res).not.toBeNull();
      byLayout.set(lv, mb.build().indices.length);
    }

    // Distinct layouts should not all collapse to the same triangle count
    expect(new Set(byLayout.values()).size).toBeGreaterThanOrEqual(8);
  });
});
