import { Game } from './core/Game.ts';

/**
 * Application entry point. Mounts the game onto `#renderCanvas` and handles startup errors.
 */
async function bootstrap(): Promise<void> {
  const canvas = document.getElementById('renderCanvas');
  if (!(canvas instanceof HTMLCanvasElement)) {
    throw new Error('Could not find <canvas id="renderCanvas"> in document.');
  }

  const game = new Game(canvas);
  await game.start();

  // Clean up GPU and WASM allocations on page teardown.
  window.addEventListener('beforeunload', () => {
    game.dispose();
  });
}

bootstrap().catch((error: unknown) => {
  console.error('Failed to initialize game:', error);
});
