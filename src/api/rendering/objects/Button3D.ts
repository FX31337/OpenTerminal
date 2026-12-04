import * as Gfx from 'three';
import { TextGeometry } from 'three/examples/jsm/geometries/TextGeometry.js';
import { loadFont3D } from './Font3D';

/**
 * Options of a `Button3D`.
 */
export interface Button3DOptions {
    /** Text drawn on the button. */
    label: string;
    /** Tooltip shown while the pointer is over the button. */
    title?: string;
    /** Width of the button in world units. */
    width?: number;
    /** Height of the button in world units. */
    height?: number;
    /** Called when the button is clicked. */
    onClick?: () => void;
}

/**
 * A clickable button drawn in the 3D scene.
 *
 * The button is a rounded quad with its label extruded as real `TextGeometry`, so the text is
 * vector geometry instead of a texture: it stays perfectly sharp at any zoom level and at any
 * camera angle, which a canvas texture cannot do.
 *
 * It is picked by the `ChartObjectManipulator`, which calls `onClick` when the button is clicked
 * and toggles `hovered` while the pointer is over it. Everything is drawn without depth testing
 * and with a high render order, so the button always stays on top of the chart it belongs to.
 */
export class Button3D extends Gfx.Group
{
    /** Text drawn on the button. */
    public label: string;

    /** Tooltip shown while the pointer is over the button. */
    public title: string;

    /** Called when the button is clicked. */
    public onClick?: () => void;

    /** Width of the button in world units. */
    private _width: number;

    /** Height of the button in world units. */
    private _height: number;

    /** Whether the pointer is currently over the button. */
    private _hovered: boolean = false;

    /** Whether the button has been disposed, so a pending font load must not add anything. */
    private _disposed: boolean = false;

    /** Rounded background quad of the button. */
    private _background: Gfx.Mesh;

    /** Material of `_background`. */
    private _backgroundMaterial: Gfx.MeshBasicMaterial;

    /** Extruded label, or `null` until the font has loaded. */
    private _text: Gfx.Mesh | null = null;

    /** Material of `_text`. */
    private _textMaterial: Gfx.MeshBasicMaterial;

    /** Render order that keeps the buttons above the chart and its labels. */
    private static readonly RENDER_ORDER: number = 1000;

    /** Depth of the extruded label, in world units. Kept tiny because the button is flat. */
    private static readonly TEXT_DEPTH: number = 0.0001;

    /**
     * Constructor.
     *
     * @param options Label, tooltip, size and click handler of the button.
     */
    public constructor(options: Button3DOptions) {
        super();

        this.label = options.label;
        this.title = options.title ?? '';
        this.onClick = options.onClick;
        this._width = options.width ?? 0.06;
        this._height = options.height ?? 0.06;

        this._backgroundMaterial = new Gfx.MeshBasicMaterial({
            color: 0x1b1b1b,
            transparent: true,
            opacity: 0.9,
            // The button is UI, so it must never be hidden by the chart geometry.
            depthTest: false,
            depthWrite: false,
            side: Gfx.DoubleSide,
        });

        this._background = new Gfx.Mesh(Button3D.createRoundedQuad(), this._backgroundMaterial);
        this._background.renderOrder = Button3D.RENDER_ORDER;
        this._background.frustumCulled = false;
        // Lets a picked mesh be resolved back to its button.
        this._background.userData.button = this;
        this.add(this._background);

        this._textMaterial = new Gfx.MeshBasicMaterial({
            color: 0x999999,
            transparent: true,
            depthTest: false,
            depthWrite: false,
            side: Gfx.DoubleSide,
        });

        this.renderOrder = Button3D.RENDER_ORDER;
        this.frustumCulled = false;

        this.applySize();
        this.rebuildText();
    }

    /** Whether the pointer is currently over the button. */
    public get hovered(): boolean {
        return this._hovered;
    }

    /** Width of the button in world units. */
    public get width(): number {
        return this._width;
    }

    /** Height of the button in world units. */
    public get height(): number {
        return this._height;
    }

    /**
     * Returns the meshes that make up the button, so they can be raycast.
     *
     * The button is a group, and the raycaster does not descend into a group's children when it is
     * given an explicit list of objects, so the meshes are handed out directly.
     */
    public getPickMeshes(): Gfx.Mesh[] {
        const meshes: Gfx.Mesh[] = [this._background];

        if (this._text)
            meshes.push(this._text);

        return meshes;
    }

    /**
     * Sets whether the pointer is over the button and recolors it accordingly.
     */
    public setHovered(hovered: boolean): void {
        if (this._hovered === hovered)
            return;

        this._hovered = hovered;

        this.applyColors();
    }

    /**
     * Changes the label drawn on the button.
     */
    public setLabel(label: string): void {
        if (this.label === label)
            return;

        this.label = label;

        this.rebuildText();
    }

    /**
     * Resizes the button, keeping its label proportional.
     */
    public setSize(width: number, height: number): void {
        if (this._width === width && this._height === height)
            return;

        this._width = width;
        this._height = height;

        this.applySize();
        this.rebuildText();
    }

    /**
     * Builds the rounded background quad.
     *
     * A `Shape` with rounded corners is extruded by zero depth, which gives a flat rounded
     * rectangle centered on the origin.
     */
    private static createRoundedQuad(): Gfx.ShapeGeometry {
        const radius = 0.05;
        const half = 0.5;
        const shape = new Gfx.Shape();

        shape.moveTo(-half + radius, -half);
        shape.lineTo(half - radius, -half);
        shape.quadraticCurveTo(half, -half, half, -half + radius);
        shape.lineTo(half, half - radius);
        shape.quadraticCurveTo(half, half, half - radius, half);
        shape.lineTo(-half + radius, half);
        shape.quadraticCurveTo(-half, half, -half, half - radius);
        shape.lineTo(-half, -half + radius);
        shape.quadraticCurveTo(-half, -half, -half + radius, -half);

        return new Gfx.ShapeGeometry(shape);
    }

    /**
     * Applies the current size to the background quad.
     */
    private applySize(): void {
        this._background.scale.set(this._width, this._height, 1);
    }

    /**
     * Rebuilds the extruded label for the current text and size.
     *
     * The text is scaled to fit the button with a small padding, so a long label shrinks instead of
     * overflowing the background.
     */
    private rebuildText(): void {
        loadFont3D()
            .then(font => {
                // The button may have been disposed while the font was loading.
                if (this._disposed)
                    return;

                this.disposeText();

                const geometry = new TextGeometry(this.label, {
                    font,
                    size: 1,
                    depth: Button3D.TEXT_DEPTH,
                    curveSegments: 8,
                    bevelEnabled: false,
                });

                geometry.computeBoundingBox();

                const box = geometry.boundingBox;

                if (!box)
                    return;

                const textWidth = Math.max(box.max.x - box.min.x, 1e-6);
                const textHeight = Math.max(box.max.y - box.min.y, 1e-6);

                // Fit the label inside the button, leaving a small padding on every side.
                const padding = 0.6;
                const scale = Math.min(
                    this._width * padding / textWidth,
                    this._height * padding / textHeight
                );

                this._text = new Gfx.Mesh(geometry, this._textMaterial);
                this._text.renderOrder = Button3D.RENDER_ORDER + 1;
                this._text.frustumCulled = false;
                this._text.scale.setScalar(scale);
                this._text.userData.button = this;

                // Center the label on the button, both horizontally and vertically.
                this._text.position.set(
                    -(box.min.x + textWidth / 2) * scale,
                    -(box.min.y + textHeight / 2) * scale,
                    0
                );

                this.add(this._text);
                this.applyColors();
            })
            .catch(error => {
                console.error('Failed to load the font used by the 3D buttons.', error);
            });
    }

    /**
     * Pushes the current hover state to the background and the label.
     */
    private applyColors(): void {
        this._backgroundMaterial.color.set(this._hovered ? 0x24402a : 0x1b1b1b);
        this._textMaterial.color.set(this._hovered ? 0x4caf50 : 0x999999);
    }

    /**
     * Releases the label geometry, keeping the shared material.
     */
    private disposeText(): void {
        if (!this._text)
            return;

        this.remove(this._text);
        this._text.geometry.dispose();
        this._text = null;
    }

    /**
     * Releases the GPU resources the button owns.
     */
    public dispose(): void {
        this._disposed = true;

        this.disposeText();

        this._background.geometry.dispose();
        this._backgroundMaterial.dispose();
        this._textMaterial.dispose();
    }
}
