import { RendererPlugin }          from "../RendererPlugin";
import { Known }                   from "@shared/api/Known";
import type { RendererRenderPass } from "../RendererRenderPass";
import * as Gfx from 'three';
import { isUiBlockingInput } from "../isUiBlockingInput";
import { ChartObjectManipulator } from "./chart/ChartObjectManipulator";

// Options for the CameraMovement plugin.
export interface CameraMovementOptions {
    speed?: number;       // Speed of camera movement.
    rotationSpeed?: number; // Speed of camera rotation.
    zoomSpeed?: number;   // Speed of camera zoom.
    enableScrollZoom?: boolean; // Whether to enable zooming with the mouse wheel.
    enablePanning?: boolean; // Whether to enable panning with the middle mouse button.
}

/**
 * CameraMovement plugin allows for camera movement and rotation using keyboard and mouse input.
 * - W/A/S/D keys for forward/left/backward/right movement.
 * - Left Mouse Button drag over empty canvas for orbit-style rotation. When the pointer is over a
 *   grid the left button scrolls that grid instead (see `ChartObjectManipulator`).
 * - Alt + Left Mouse Button for orbit-style rotation anywhere.
 * - Right Mouse Button for orbit-style rotation.
 * - Middle Mouse Button for panning in world-aligned X/Y axes.
 * - Alt + Both Mouse Buttons for orbit-style panning in camera local space.
 * - Mouse Wheel for zooming in/out.
 */
@Known.class('BuiltIn.CameraMovement')
export class CameraMovement extends RendererPlugin<CameraMovementOptions>
{
    // Whether the W/A/S/D keys are currently pressed.
    private keysPressed: Record<string, boolean> = {};

    // Whether the Alt key is currently pressed.
    private isAltPressed = false;

    // Whether the mouse is currently being dragged for camera rotation.
    private isDragging = false;

    // Whether the mouse is currently being dragged for camera panning.
    private lastMouseX = 0;

    // Last mouse Y position for panning.
    private lastMouseY = 0;

    // Whether the mouse is currently being dragged for camera panning.
    private isPanning = false;

    // Stable listener references so unmounted() can remove exactly what mounted() added.
    private readonly onKeyDown = (e: KeyboardEvent): void => this.handleKeyDown(e);
    private readonly onKeyUp = (e: KeyboardEvent): void => this.handleKeyUp(e);
    private readonly onMouseDown = (e: MouseEvent): void => this.handleMouseDown(e);
    private readonly onMouseDownBlur = (): void => { (document.activeElement as HTMLElement | null)?.blur(); };
    private readonly onMouseMove = (e: MouseEvent): void => this.handleMouseMove(e);
    private readonly onMouseUp = (e: MouseEvent): void => this.handleMouseUp(e);
    private readonly onBlur = (): void => this.handleBlur();
    private readonly onWheel = (e: WheelEvent): void => this.handleWheel(e);

    /**
     * Creates a new CameraMovement plugin instance.
     * @param rendererPass The render pass that this plugin is attached to.
     * @param options Optional configuration options for camera movement.
     */
    public constructor(rendererPass: RendererRenderPass, options?: CameraMovementOptions)
    {
        super(rendererPass, options);
    }

    /**
     * @inheritdoc
     */
    public override mounted(canvas: HTMLCanvasElement): void {
        window.addEventListener('keydown', this.onKeyDown);
        window.addEventListener('keyup', this.onKeyUp);
        canvas.addEventListener('mousedown', this.onMouseDown);
        canvas.addEventListener('mousedown', this.onMouseDownBlur);
        window.addEventListener('mousemove', this.onMouseMove);
        window.addEventListener('mouseup', this.onMouseUp);
        window.addEventListener('blur', this.onBlur);

        if (this.options?.enableScrollZoom)
            canvas.addEventListener('wheel', this.onWheel, { passive: false });
    }

    /**
     * @inheritdoc
     */
    public override unmounted(canvas: HTMLCanvasElement): void {
        window.removeEventListener('keydown', this.onKeyDown);
        window.removeEventListener('keyup', this.onKeyUp);
        canvas.removeEventListener('mousedown', this.onMouseDown);
        canvas.removeEventListener('mousedown', this.onMouseDownBlur);
        window.removeEventListener('mousemove', this.onMouseMove);
        window.removeEventListener('mouseup', this.onMouseUp);
        window.removeEventListener('blur', this.onBlur);

        if (this.options?.enableScrollZoom)
            canvas.removeEventListener('wheel', this.onWheel);
    }

    /**
     * @inheritdoc
     */
    public override update(renderPass: RendererRenderPass): void {
        this.moveCamera(renderPass);
    }

    /**
     * @inheritdoc
     */
    public override onChangeViewport(): void {
    }

    /**
     * Moves the camera based on the current keyboard input (W/A/S/D keys).
     * @param renderPass The current render pass being updated.
     */
    private moveCamera(renderPass: RendererRenderPass): void {
        if (!renderPass?.activeScene?.activeCamera)
            return;

        // Keyboard movement is a canvas operation, so it must not keep flying the camera while the
        // pointer is over another part of the page. The pressed keys are kept, so movement resumes
        // as soon as the pointer is back over the canvas.
        if (!this.renderer.isPointerOver)
            return;

        const camera = renderPass.activeScene.activeCamera;
        const dir = new Gfx.Vector3();

        if (this.keysPressed['w']) dir.z -= 1;
        if (this.keysPressed['s']) dir.z += 1;
        if (this.keysPressed['a']) dir.x -= 1;
        if (this.keysPressed['d']) dir.x += 1;
        if (this.keysPressed['q']) dir.y += 1;
        if (this.keysPressed['z']) dir.y -= 1;
        if (this.keysPressed['e']) dir.y -= 1;

        if (dir.lengthSq() > 0) {
            dir.normalize();
            const forward = new Gfx.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
            const right = new Gfx.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);

            const movement = new Gfx.Vector3();
            movement.addScaledVector(forward, -dir.z);
            movement.addScaledVector(right, dir.x);
            movement.addScaledVector(new Gfx.Vector3(0, 1, 0), dir.y);
            movement.multiplyScalar(this.options?.speed ?? 0.03);
            camera.position.add(movement);
        }
    }

    /**
     * Handles the keydown event to track which keys are currently pressed.
     * @param e The keyboard event.
     */
    private handleKeyDown(e: KeyboardEvent): void {
        if (isUiBlockingInput())
            return;

        this.keysPressed[e.key.toLowerCase()] = true;
    }

    /**
     * Handles the keyup event to track which keys are no longer pressed.
     * @param e The keyboard event.
     */
    private handleKeyUp(e: KeyboardEvent): void {
        this.keysPressed[e.key.toLowerCase()] = false;
    }

    /**
     * Handles the blur event to reset the state of the camera movement.
     */
    private handleBlur(): void {
        this.keysPressed = {};
        this.isDragging = false;
        this.isAltPressed = false;
        this.isPanning = false;
    }

    /**
     * Handles the mousedown event to initiate camera movement.
     * @param e The mouse event.
     */
    private handleMouseDown(e: MouseEvent): void {
        if (e.altKey)
            this.isAltPressed = true;

        // The left button rotates the camera only when the pointer is not over the chart: over a
        // grid the same button scrolls that grid, and over a grid's title strip it drags the grid,
        // which `ChartObjectManipulator` handles.
        const overGrid = e.button === 0 && !e.altKey && this.isPointerOverChart(e);

        if (e.altKey && e.button === 0 || e.button === 2 || (e.button === 0 && !overGrid)) {
            this.isDragging = true;
            this.lastMouseX = e.clientX;
            this.lastMouseY = e.clientY;
            e.preventDefault();
        }

        if (e.button === 1) {
            this.lastMouseX = e.clientX;
            this.lastMouseY = e.clientY;
            e.preventDefault();
        }
    }

    /**
     * Returns whether the pointer of the given event is over a part of the chart that owns the
     * left mouse button: a grid, a grid's title strip or a 3D button.
     *
     * The chart manipulator owns the hit-testing, so it is asked instead of duplicating the pane
     * geometry here. When the plugin is missing (e.g. a scene without a chart) the pointer is
     * treated as being over empty canvas, so the camera stays rotatable.
     */
    private isPointerOverChart(e: MouseEvent): boolean {
        const manipulator = this.rendererPass.tryGetPlugin(ChartObjectManipulator);

        return manipulator ? manipulator.isPointerOverChartAt(e.clientX, e.clientY) : false;
    }

    /**
     * Returns the yaw/pitch that keeps the scene point under the cursor under the cursor.
     *
     * A pure rotation about the camera centre moves a point by the angle between the view rays
     * through the old and new cursor pixels, so the scene follows the mouse like a turned cylinder.
     */
    private getRotationDelta(e: MouseEvent): { yaw: number; pitch: number } {
        const native = this.camera?.native;
        const dom = this.renderer.native.domElement;

        if (!(native instanceof Gfx.PerspectiveCamera) || dom.clientHeight === 0) {
            const speed = this.options?.rotationSpeed ?? 0.0027;

            return { yaw: (e.clientX - this.lastMouseX) * speed, pitch: (e.clientY - this.lastMouseY) * speed };
        }

        const rect = dom.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const focal = (rect.height / 2) / Math.tan(Gfx.MathUtils.degToRad(native.fov) / 2);

        return {
            yaw: Math.atan((e.clientX - centerX) / focal) - Math.atan((this.lastMouseX - centerX) / focal),
            pitch: Math.atan((e.clientY - centerY) / focal) - Math.atan((this.lastMouseY - centerY) / focal),
        };
    }

    /**
     * Handles the mousemove event to update the camera's position and rotation based on mouse input.
     * @param e The mouse event.
     */
    private handleMouseMove(e: MouseEvent): void {
        const camera = this.camera;
        if (!camera)
            return;

        // Mouse movement is tracked on the window so a drag keeps working when the cursor briefly
        // leaves the canvas, but the camera must only react while the pointer is over the canvas.
        if (!this.renderer.isPointerOver) {
            this.isDragging = false;
            this.isPanning = false;
            return;
        }

        // Middle mouse button held: pan camera in world-aligned X/Y axes.
        if (this.options?.enablePanning && e.buttons & 4) {
            const deltaX = e.clientX - this.lastMouseX;
            const deltaY = e.clientY - this.lastMouseY;

            const cam = camera.native;
            const viewW = this.rendererPass.renderer.native.domElement.clientWidth;
            const viewH = this.rendererPass.renderer.native.domElement.clientHeight;

            let worldPerPixelX = 1;
            let worldPerPixelY = 1;

            if (cam instanceof Gfx.OrthographicCamera) {
                worldPerPixelX = (cam.right - cam.left) / (viewW * cam.zoom);
                worldPerPixelY = (cam.top - cam.bottom) / (viewH * cam.zoom);
            }

            const right = new Gfx.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
            const up = new Gfx.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);

            camera.position.addScaledVector(right, -deltaX * worldPerPixelX);
            camera.position.addScaledVector(up, deltaY * worldPerPixelY);

            this.lastMouseX = e.clientX;
            this.lastMouseY = e.clientY;
            return;
        }

        // Left button (over empty canvas), Alt + left, or right button: orbit-style rotation.
        // Alt + both buttons is panning, so it must not enter the rotation branch first.
        if (!(this.isAltPressed && e.buttons >= 3) && ((this.isAltPressed && this.isDragging) || e.buttons === 2 || (this.isDragging && (e.buttons & 1)))) {
            const { yaw, pitch } = this.getRotationDelta(e);

            // The right button rotates in the opposite direction to the left one, so the two
            // buttons feel like mirror images of each other.
            const reverse = (e.buttons & 2) !== 0;
            const yawDelta = reverse ? -yaw : yaw;
            const pitchDelta = reverse ? -pitch : pitch;

            const euler = new Gfx.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
            euler.y += yawDelta;
            const PI_2 = Math.PI / 2;
            euler.x = Math.max(-PI_2, Math.min(PI_2, euler.x + pitchDelta));
            euler.z = 0;

            camera.quaternion.setFromEuler(euler);

            this.lastMouseX = e.clientX;
            this.lastMouseY = e.clientY;
        }

        // Alt + both mouse buttons held: orbit-style pan in camera local space.
        if (this.isAltPressed && e.buttons >= 3) {
            if (!this.isPanning) {
                this.isPanning = true;
                this.lastMouseX = e.clientX;
                this.lastMouseY = e.clientY;
                return;
            }

            const deltaX = e.clientX - this.lastMouseX;
            const deltaY = e.clientY - this.lastMouseY;

            const panSpeed = 0.01;
            const right = new Gfx.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
            const up = new Gfx.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);

            camera.position.addScaledVector(right, -deltaX * panSpeed);
            camera.position.addScaledVector(up, deltaY * panSpeed);

            this.lastMouseX = e.clientX;
            this.lastMouseY = e.clientY;
        }
    }

    /**
     * Handles the mouseup event to stop camera movement.
     * @param e The mouse event.
     */
    private handleMouseUp(e: MouseEvent): void {
        this.isPanning = false;
        this.isDragging = false;
        this.isAltPressed = false;
    }

    /**
     * Handles the mouse wheel event to zoom the camera in or out.
     * @param e The wheel event.
     */
    private handleWheel(e: WheelEvent): void {
        e.preventDefault();

        const camera = this.camera;
        if (!camera)
            return;

        let zoom = 1;
        if (e.deltaY < 0)
            zoom = Math.min(32, (this as any)._zoom * 2);
        else
            zoom = Math.max(0.1, (this as any)._zoom / 2);
        (this as any)._zoom = zoom;

        if (camera.native instanceof Gfx.OrthographicCamera) {
          // Adjust the zoom level for orthographic cameras.
            camera.native.zoom = zoom;
            camera.native.updateProjectionMatrix();
        }
        else if (camera.native instanceof Gfx.PerspectiveCamera) {
            // Adjust the camera's position for perspective cameras to simulate zooming.
            const forward = new Gfx.Vector3(0, 0, 1).applyQuaternion(camera.quaternion);
            const zoomAmount = e.deltaY * 0.01 * (this.options?.speed ?? 0.03) * 5;
            camera.position.addScaledVector(forward, zoomAmount);
        }
    }
}
