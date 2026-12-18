// A complete frame and queued backpressure are different bounds. A healthy
// connection must be able to deliver one frame at the Android receive limit.
export const MAX_SERVER_FRAME = 4 * 1024 * 1024;
export const MAX_PEER_BUFFER = 8 * 1024 * 1024;
