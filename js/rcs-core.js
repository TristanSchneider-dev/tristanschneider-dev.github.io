// Monostatic radar cross section (RCS) of a triangle mesh using
// Physical Optics (PO). Every illuminated triangle contributes the exact
// PO surface integral of a flat facet; contributions are summed coherently.
//
//   sigma = (k^2 / pi) * | sum_i (n_i . d) * Int_Ti exp(j 2k d.r) dS |^2
//
// d = unit vector from the target towards the radar, k = 2 pi / lambda.
// Simplifications: single bounce, no shadowing between facets,
// no edge diffraction, polarisation ignored (scalar PO).

export const FLOATS_PER_TRI = 13; // a(3) e1(3) e2(3) n(3) area(1)
const C0 = 299792458;

// Packs a flat array of vertex positions (9 floats per triangle) into the
// layout used by the solver. Degenerate triangles are dropped. If the mesh
// encloses a negative volume (normals pointing inwards) all triangles are flipped.
export function packTriangles(pos) {
    const n = Math.floor(pos.length / 9);
    let vol = 0;
    for (let i = 0; i < n; i++) {
        const o = i * 9;
        const ax = pos[o], ay = pos[o + 1], az = pos[o + 2];
        const bx = pos[o + 3], by = pos[o + 4], bz = pos[o + 5];
        const cx = pos[o + 6], cy = pos[o + 7], cz = pos[o + 8];
        vol += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
    }
    const flip = vol < 0;

    const out = new Float64Array(n * FLOATS_PER_TRI);
    let count = 0;
    for (let i = 0; i < n; i++) {
        const o = i * 9;
        const ax = pos[o], ay = pos[o + 1], az = pos[o + 2];
        let bx = pos[o + 3], by = pos[o + 4], bz = pos[o + 5];
        let cx = pos[o + 6], cy = pos[o + 7], cz = pos[o + 8];
        if (flip) {
            [bx, cx] = [cx, bx];
            [by, cy] = [cy, by];
            [bz, cz] = [cz, bz];
        }
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        const len = Math.hypot(nx, ny, nz);
        if (len < 1e-14) continue;
        const p = count * FLOATS_PER_TRI;
        out[p] = ax; out[p + 1] = ay; out[p + 2] = az;
        out[p + 3] = e1x; out[p + 4] = e1y; out[p + 5] = e1z;
        out[p + 6] = e2x; out[p + 7] = e2y; out[p + 8] = e2z;
        out[p + 9] = nx / len; out[p + 10] = ny / len; out[p + 11] = nz / len;
        out[p + 12] = len / 2;
        count++;
    }
    return { tris: out.slice(0, count * FLOATS_PER_TRI), count, flipped: flip };
}

export function waveNumber(freqHz) {
    return 2 * Math.PI * freqHz / C0;
}

// Direction from target to radar for azimuth/elevation in radians.
// Azimuth 0 = +Z (front), 90 deg = -X, so the polar plot reads like a top view.
export function direction(az, el) {
    const ce = Math.cos(el);
    return [-ce * Math.sin(az), Math.sin(el), ce * Math.cos(az)];
}

const EPS = 1e-3;

// sigma in m^2 for the radar direction (dx, dy, dz).
export function rcs(tris, count, k, dx, dy, dz) {
    const wx = 2 * k * dx, wy = 2 * k * dy, wz = 2 * k * dz;
    let sre = 0, sim = 0;

    for (let i = 0; i < count; i++) {
        const p = i * FLOATS_PER_TRI;
        const cosI = tris[p + 9] * dx + tris[p + 10] * dy + tris[p + 11] * dz;
        if (cosI <= 0) continue; // facet faces away from the radar

        const phi0 = wx * tris[p] + wy * tris[p + 1] + wz * tris[p + 2];
        let x1 = wx * tris[p + 3] + wy * tris[p + 4] + wz * tris[p + 5];
        let x2 = wx * tris[p + 6] + wy * tris[p + 7] + wz * tris[p + 8];

        // Simplex integral  Int_{u,v>=0, u+v<=1} exp(j(x1 u + x2 v)) du dv
        // equals minus the second divided difference of exp(jx) at {0, x1, x2}.
        // Nearly coinciding nodes are separated by EPS (error ~EPS, harmless).
        if (Math.abs(x1) < EPS) x1 = EPS;
        while (Math.abs(x2) < EPS || Math.abs(x2 - x1) < EPS) x2 += EPS;

        const c1 = Math.cos(x1), s1 = Math.sin(x1);
        const c2 = Math.cos(x2), s2 = Math.sin(x2);
        const d0 = 1 / (x1 * x2);
        const d1 = 1 / (x1 * (x1 - x2));
        const d2 = 1 / (x2 * (x2 - x1));
        const fre = -(d0 + c1 * d1 + c2 * d2);
        const fim = -(s1 * d1 + s2 * d2);

        // I = 2 A exp(j phi0) F, weighted by the cosine of incidence
        const scale = 2 * tris[p + 12] * cosI;
        const cp = Math.cos(phi0), sp = Math.sin(phi0);
        sre += scale * (cp * fre - sp * fim);
        sim += scale * (cp * fim + sp * fre);
    }
    return (k * k / Math.PI) * (sre * sre + sim * sim);
}

export function toDb(sigma) {
    return 10 * Math.log10(Math.max(sigma, 1e-20));
}
