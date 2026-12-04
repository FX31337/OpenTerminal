import { FontLoader, type Font } from 'three/examples/jsm/loaders/FontLoader.js';
import helvetikerBold from 'three/examples/fonts/helvetiker_bold.typeface.json?url';

/**
 * Font shared by every piece of 3D text in the scene.
 *
 * The typeface is a JSON file bundled with three.js, so it is fetched from the app's own assets and
 * needs no network access. It is loaded once and reused, because parsing the typeface is the
 * expensive part of building a `TextGeometry`.
 */
let fontPromise: Promise<Font> | null = null;

/**
 * Loads the font used by the 3D text, once.
 */
export function loadFont3D(): Promise<Font> {
    fontPromise ??= new FontLoader().loadAsync(helvetikerBold);

    return fontPromise;
}
