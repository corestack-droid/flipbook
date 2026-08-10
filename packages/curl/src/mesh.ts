/**
 * The page as a grid of triangles.
 *
 * Built once, at construction, and never rebuilt. Only uniforms change per frame —
 * the crease can be anywhere at any angle without touching a byte of this, which
 * is the whole reason the deformation lives in the vertex shader and not here.
 *
 * Vertices are stored normalised, `[0,1]²` over the page, rather than in design
 * units. One mesh then serves every page size, every zoom level and both halves
 * of a spread, and resizing the book uploads nothing.
 */

/**
 * Grid resolution.
 *
 * 64×64 is chosen so a crease can fall anywhere at any angle without the curl
 * showing facets. If profiling ever says it is too many, cut rows before columns:
 * a crease is more often nearer vertical than horizontal, so columns are doing
 * more of the work. Then re-check a diagonal drag from a bottom corner, which puts
 * the crease at its worst angle relative to the grid.
 */
export const MESH_COLS = 64;
export const MESH_ROWS = 64;

export interface Mesh {
  /** Interleaved `(u, v)` pairs in `[0,1]²`, one per vertex. */
  grid: Float32Array;
  /** Triangle indices into `grid`. */
  index: Uint16Array;
  /** How many indices to draw. */
  count: number;
}

/**
 * Build the grid.
 *
 * `Uint16Array` indices are deliberate and have room to spare: 65×65 is 4225
 * vertices against a 65535 ceiling, so the resolution could double twice over
 * before this needs to become a 32-bit buffer.
 */
export function buildMesh(cols = MESH_COLS, rows = MESH_ROWS): Mesh {
  const across = cols + 1;
  const down = rows + 1;

  const grid = new Float32Array(across * down * 2);
  for (let j = 0; j < down; j++) {
    for (let i = 0; i < across; i++) {
      const at = (j * across + i) * 2;
      grid[at] = i / cols;
      grid[at + 1] = j / rows;
    }
  }

  const index = new Uint16Array(cols * rows * 6);
  let at = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const topLeft = j * across + i;
      const topRight = topLeft + 1;
      const bottomLeft = topLeft + across;
      const bottomRight = bottomLeft + 1;
      // Consistent winding across the whole sheet, so `gl_FrontFacing` means one
      // thing everywhere. The two-sided shading in §4 selects a face by that test,
      // and a flipped triangle would show the reverse page in a patch.
      index[at++] = topLeft;
      index[at++] = bottomLeft;
      index[at++] = topRight;
      index[at++] = topRight;
      index[at++] = bottomLeft;
      index[at++] = bottomRight;
    }
  }

  return { grid, index, count: index.length };
}
