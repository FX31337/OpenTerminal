import * as Gfx                                          from 'three';
import { Scene }                                         from './Scene';
import { Camera }                                        from './Camera';
import { RendererPlugin }                                from "./RendererPlugin";
import { PostProcessing }                                from './plugins/PostProcessing';
import { Known }                                         from '@shared/api/Known';
import { render }                                        from 'vue';
import { RendererRenderPass, RendererRenderPassOptions } from './RendererRenderPass';

/**
 * Renderer class that extends THREE.WebGLRenderer to handle rendering scenes with plugins.
 */
@Known.class('BuiltIn.Renderer')
export class Renderer
{
    /**
     * Monotonically increasing id bumped once per real animation frame (not per internal render call).
     * SSAA and other multi-sample passes call WebGLRenderer.render() several times per visible frame,
     * each of which triggers a full scene updateMatrixWorld() traversal. Objects that do expensive
     * per-frame work (grid layout, label DOM updates, etc.) inside updateMatrixWorld() should compare
     * against this id to only run that work once per actual frame.
     */
    public static frameId: number = 0;

    // Native WebGLRenderer instance used for rendering.
    public native: Gfx.WebGLRenderer;

    // List of render passes that will be executed in order.
    private renderPasses: RendererRenderPass[] = [];

    // Map of render passes by name for easy access.
    private renderPassesByName: Record<string, RendererRenderPass> = {};

    // Options used to create the WebGLRenderer instance.
    private options: Gfx.WebGLRendererParameters;

    // Container where the renderer's canvas will be appended.
    public container: HTMLDivElement | undefined;

    // Container the pointer-over listeners are currently attached to.
    private pointerTrackingContainer: HTMLDivElement | undefined;

    // Whether the mouse pointer is currently over the renderer's container.
    private _isPointerOver: boolean = false;

    /**
     * Whether the mouse pointer is currently over the renderer's container.
     *
     * Plugins use this to ignore mouse input that happens outside the canvas — e.g. while the
     * cursor is over the side panel — so orbiting, panning, zooming, scrolling and hovering only
     * react while the pointer is actually over the canvas.
     */
    public get isPointerOver(): boolean {
        return this._isPointerOver;
    }

    /** Marks the pointer as being over the container. */
    private handlePointerEnter = (): void => {
        this._isPointerOver = true;
    };

    /** Marks the pointer as having left the container. */
    private handlePointerLeave = (): void => {
        this._isPointerOver = false;
    };

    /** Prevents the browser context menu on the canvas. */
    private handleContextMenu = (e: Event): void => {
        e.preventDefault();
    };

    /**
     * Custom renderer class that extends THREE.WebGLRenderer
     */
    constructor(containerOrRenderer?: HTMLDivElement | Renderer | null, options: Gfx.WebGLRendererParameters | null = { antialias: true }, scene?: Scene, runAfter: boolean = false)
    {
        this.native = new Gfx.WebGLRenderer(options ?? {});
        this.options = options ?? {};

        if (containerOrRenderer instanceof HTMLDivElement)
            this.setContainer(containerOrRenderer);

        if (true)
            this.native.setAnimationLoop(this.animationLoop.bind(this));
        else {
            const animate = (time: DOMHighResTimeStamp) => {
                // XRFrame is not available here, so pass undefined.
                this.animationLoop(time, undefined as any);
                window.requestAnimationFrame(animate);
            };
            window.requestAnimationFrame(animate);
        }
    }

    /**
     * Adds a render pass at the specified order in the renderPasses array.
     * Order = 0 means the first render pass, order = 1 means the second render pass, etc.
     * To add a render pass at the end of the array, omit order parameter.
     */
    addRenderPass(options: RendererRenderPassOptions, order?: number): RendererRenderPass
    {
        const rendererPass = new RendererRenderPass(this, options);

        // Insert the render pass into the array at the specified order.
        if (typeof order === 'number')
            this.renderPasses.splice(order, 0, rendererPass);
        else
            this.renderPasses.push(rendererPass);

        if (options.name)
            this.renderPassesByName[options.name] = rendererPass;

        return rendererPass;
    }

    /**
     * Retrieves a render pass by its name.
     */
    getRenderPass(name: string): RendererRenderPass | undefined {
        return this.renderPassesByName[name];
    }

    /**
     * Animation loop for the renderer. Renders all registered render passes.
     */
    animationLoop (time: DOMHighResTimeStamp, frame: XRFrame): void
    {
        Renderer.frameId++;

        if (this.container)
            this.update(this.container, time, frame);
    }

    clientToViewport(client: Gfx.Vector2): Gfx.Vector2
    {
        if (!this.container)
            throw new Error('Container is not set. Please set the container before using clientToViewport.');

        // Convert client coordinates to normalized viewport coordinates between 0 and 1.0.
        const rect = this.container.getBoundingClientRect();
        const x = (client.x - rect.left) / rect.width * 2 - 1;
        const y = 1 - ((client.y - rect.top) / rect.height * 2);

        return new Gfx.Vector2(x, y);
    }

    viewportToClient(viewport: Gfx.Vector2): Gfx.Vector2
    {
        if (!this.container)
            throw new Error('Container is not set. Please set the container before using viewportToClient.');

        const rect = this.container.getBoundingClientRect();
        const x = ((viewport.x + 1) / 2) * rect.width + rect.left;
        const y = ((1 - viewport.y) / 2) * rect.height + rect.top;

        return new Gfx.Vector2(x, y);
    }

    setContainer(container: HTMLDivElement): void
    {
        container.style.position = 'relative';

        // Remove any existing <canvas> elements from the container except this.domElement and check if domElement is present.
        let found = false;

        for (let child = container.firstChild; child; )
        {

            if (child instanceof HTMLCanvasElement)
            {
                if (child === this.native.domElement)
                    found = true;
                else
                {
                    container.removeChild(child);
                    break;
                }
            }

            child = child.nextSibling;
        }

        if (!found)
            container.appendChild(this.native.domElement);

        // Disabling context menu on right click for the canvas to prevent default browser context menu.
        this.native.domElement.addEventListener('contextmenu', this.handleContextMenu);
        this.native.domElement.style.position = 'absolute';
        this.native.domElement.style.top = '0';
        this.native.domElement.style.left = '0';
        this.native.domElement.style.width = '100%';
        this.native.domElement.style.height = '100%';

        this.container = container;

        // Track whether the pointer is over the canvas so plugins can ignore input that happens
        // elsewhere in the page. `pointerenter`/`pointerleave` do not bubble, but they do fire for
        // the container when the pointer enters or leaves any of its descendants.
        if (this.pointerTrackingContainer !== container)
        {
            this.pointerTrackingContainer?.removeEventListener('pointerenter', this.handlePointerEnter);
            this.pointerTrackingContainer?.removeEventListener('pointerleave', this.handlePointerLeave);

            container.addEventListener('pointerenter', this.handlePointerEnter);
            container.addEventListener('pointerleave', this.handlePointerLeave);

            this.pointerTrackingContainer = container;

            // The pointer may already be over the container when it is first attached.
            this._isPointerOver = container.matches(':hover');
        }
    }

    /**
     * Updates the renderer with canvas size. Also sets the pixel ratio.
     */
    update(container: HTMLDivElement, time: DOMHighResTimeStamp, frame: XRFrame): void
    {
        this.setContainer(container);

        // Update the renderer size based on the canvas dimensions.
        this.native.setSize(container.clientWidth, container.clientHeight, false);
        this.native.setPixelRatio(window.devicePixelRatio);

        for (const pass of this.renderPasses)
        {
            if (!pass.activeScene || !pass.camera)
                continue;

            RendererRenderPass.Current = pass;

            pass.activeScene.update(this);

            pass.beforeRender?.(pass, this, pass.activeScene, pass.camera);

            let alreadyRendered = false;

            // Search for PostProcessing plugin, if found, call its update() method. If no found, use this.render() method.
            for (const key in pass.plugins)
            {
                if (pass.plugins[key] instanceof PostProcessing) {
                    // PostProcessing plugin found, rendering with post-processing.
                    pass.plugins[key].update(pass);
                    // Exit after the first plugin that handles rendering.
                    alreadyRendered = true;
                    break;
                }
            }

            if (!alreadyRendered && pass.activeScene && pass.camera) {
                // Updating plugins that don't handle rendering, e.g. ObjectPicker, FpsDisplay, etc.
                for (const key in pass.plugins)
                    pass.plugins[key].update(pass);

                this.native.render(pass.activeScene, pass.camera.native);
            }
        }
    }
}
