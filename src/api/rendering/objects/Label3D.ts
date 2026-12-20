import * as Gfx from 'three';
import { TextGeometry } from 'three/examples/jsm/geometries/TextGeometry.js';
import { loadFont3D } from './Font3D';

/**
 * Options of a `Label3D`.
 */
export interface Label3DOptions {
    /** Lines of text. */
    lines: string[];
    /** Color of the text as 0xRRGGBB. */
    color?: number;
    /** Height of one line of text in world units. */
    lineHeight?: number;
    /** Horizontal alignment of the text relative to the label's origin. */
    align?: 'left' | 'right';
    /**
     * How the lines are laid out.
     *
     * `'vertical'` (the default) stacks them top to bottom, `'horizontal'` puts them in a single
     * row separated by `separator`.
     */
    direction?: 'vertical' | 'horizontal';
    /** Text drawn between two entries when `direction` is `'horizontal'`. */
    separator?: string;
}

/**
 * A block of text drawn in the 3D scene.
 *
 * The text is extruded as real `TextGeometry`, so it is vector geometry instead of a texture: it
 * stays perfectly sharp at any zoom level and at any camera angle. It is drawn without depth
 * testing and with a high render order, so it always stays on top of the chart it belongs to.
 *
 * The label is anchored at its origin: `align: 'left'` grows to the right, `align: 'right'` grows
 * to the left. Vertically the first line sits at the origin and the following lines go downwards.
 */
export class Label3D extends Gfx.Group
{
    /** Lines of text. */
    public lines: string[];

    /** Color of the text as 0xRRGGBB. */
    public color: number;

    /** Height of one line of text in world units. */
    public lineHeight: number;

    /** Horizontal alignment of the text relative to the label's origin. */
    public align: 'left' | 'right';

    /** How the lines are laid out. */
    public direction: 'vertical' | 'horizontal';

    /** Text drawn between two entries when `direction` is `'horizontal'`. */
    public separator: string;

    /** Meshes of the individual lines. */
    private _lineMeshes: Gfx.Mesh[] = [];

    /** Material shared by every line. */
    private _material: Gfx.MeshBasicMaterial;

    /** Whether the label has been disposed, so a pending font load must not add anything. */
    private _disposed: boolean = false;

    /** Render order that keeps the label above the chart and its grid. */
    private static readonly RENDER_ORDER: number = 1000;

    /** Depth of the extruded text, in world units. Kept tiny because the label is flat. */
    private static readonly TEXT_DEPTH: number = 0.0001;

    /**
     * Constructor.
     *
     * @param options Lines, color, line height and alignment of the label.
     */
    public constructor(options: Label3DOptions) {
        super();

        this.lines = options.lines;
        this.color = options.color ?? 0x999999;
        this.lineHeight = options.lineHeight ?? 0.05;
        this.align = options.align ?? 'left';
        this.direction = options.direction ?? 'vertical';
        this.separator = options.separator ?? '   ';

        this._material = new Gfx.MeshBasicMaterial({
            color: this.color,
            transparent: true,
            depthTest: false,
            depthWrite: false,
            side: Gfx.DoubleSide,
        });

        this.renderOrder = Label3D.RENDER_ORDER;
        this.frustumCulled = false;

        this.rebuild();
    }

    /**
     * Replaces the text of the label.
     */
    public setLines(lines: string[]): void {
        if (this.lines.length === lines.length && this.lines.every((line, index) => line === lines[index]))
            return;

        this.lines = lines;

        this.rebuild();
    }

    /**
     * Changes the color of the text.
     */
    public setColor(color: number): void {
        if (this.color === color)
            return;

        this.color = color;
        this._material.color.set(color);
    }

    /**
     * Rebuilds the geometry of every line.
     *
     * Each line is scaled so its height is exactly `lineHeight`, which keeps the lines evenly
     * spaced no matter how tall the glyphs of a particular line are. In horizontal mode the lines
     * are joined into a single row, separated by `separator`.
     */
    private rebuild(): void {
        loadFont3D()
            .then(font => {
                // The label may have been disposed while the font was loading.
                if (this._disposed)
                    return;

                this.disposeLines();

                const texts = this.direction === 'horizontal'
                    ? [this.lines.filter(line => line.length > 0).join(this.separator)]
                    : this.lines;

                for (let i = 0; i < texts.length; i++) {
                    const text = texts[i];

                    if (!text)
                        continue;

                    const geometry = new TextGeometry(text, {
                        font,
                        size: 1,
                        depth: Label3D.TEXT_DEPTH,
                        curveSegments: 6,
                        bevelEnabled: false,
                    });

                    geometry.computeBoundingBox();

                    const box = geometry.boundingBox;

                    if (!box)
                        continue;

                    const textHeight = Math.max(box.max.y - box.min.y, 1e-6);
                    const scale = this.lineHeight / textHeight;

                    const mesh = new Gfx.Mesh(geometry, this._material);
                    mesh.renderOrder = Label3D.RENDER_ORDER;
                    mesh.frustumCulled = false;
                    mesh.scale.setScalar(scale);

                    // The first line sits at the origin, the following ones go downwards.
                    const y = -i * this.lineHeight * 1.25;

                    mesh.position.set(
                        this.align === 'right' ? -box.max.x * scale : -box.min.x * scale,
                        y - box.max.y * scale,
                        0
                    );

                    this._lineMeshes.push(mesh);
                    this.add(mesh);
                }
            })
            .catch(error => {
                console.error('Failed to load the font used by the 3D labels.', error);
            });
    }

    /**
     * Releases the geometry of every line, keeping the shared material.
     */
    private disposeLines(): void {
        for (const mesh of this._lineMeshes) {
            this.remove(mesh);
            mesh.geometry.dispose();
        }

        this._lineMeshes = [];
    }

    /**
     * Releases the GPU resources the label owns.
     */
    public dispose(): void {
        this._disposed = true;

        this.disposeLines();
        this._material.dispose();
    }
}
