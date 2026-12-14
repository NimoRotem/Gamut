/** The native addon behind sherpa-onnx-node's wrappers; the worker calls it directly. */
declare module 'sherpa-onnx-node/addon.js' {
  const addon: Record<string, (...args: unknown[]) => unknown>
  export default addon
}
