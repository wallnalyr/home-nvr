/** The parts of @cycjimmy/jsmpeg-player that are used; it has no types. */
declare module "@cycjimmy/jsmpeg-player" {
  export interface JSMpegDestination {
    write(data: ArrayBuffer | Uint8Array): void;
  }

  /** Where the video comes from; see AjaxSource and WSSource in the library. */
  export interface JSMpegSource {
    streaming: boolean;
    established: boolean;
    completed: boolean;
    progress: number;
    connect(destination: JSMpegDestination): void;
    start(): void;
    resume(headroom: number): void;
    destroy(): void;
  }

  export interface JSMpegOptions {
    canvas: HTMLCanvasElement;
    source?: new (url: string, options: JSMpegOptions) => JSMpegSource;
    audio?: boolean;
    disableGl?: boolean;
    disableWebAssembly?: boolean;
    videoBufferSize?: number;
    pauseWhenHidden?: boolean;
    onVideoDecode?: () => void;
  }

  const JSMpeg: {
    Player: new (url: string, options: JSMpegOptions) => { destroy(): void };
  };
  export default JSMpeg;
}
