import { ensureMoonshineRunning } from '../companion/src/moonshine-docker.ts';

export async function main() {
  await ensureMoonshineRunning();
  return 'ok';
}
