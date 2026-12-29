import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

export const LOCAL_DRACO_DECODER_PATH = '/draco/gltf/';

let sharedDracoLoader: DRACOLoader | null = null;

export function getSharedDracoLoader(): DRACOLoader {
  if (!sharedDracoLoader) {
    const dracoLoader = new DRACOLoader();
    dracoLoader.setDecoderPath(LOCAL_DRACO_DECODER_PATH);
    dracoLoader.setDecoderConfig({ type: 'wasm' });
    sharedDracoLoader = dracoLoader;
  }
  return sharedDracoLoader;
}

export function createConfiguredGLTFLoader(): GLTFLoader {
  const loader = new GLTFLoader();
  loader.setDRACOLoader(getSharedDracoLoader());
  return loader;
}
