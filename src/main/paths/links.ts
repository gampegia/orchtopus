// The network-path link walk lives with the detector (`src/shared/detector/links.ts`), which
// needs it before any realpath; the main process keeps importing it from here.
export * from '../../shared/detector/links';
