This plan was written by a session working in acme-app; the lead reviews it before Plan Go.

# acme-app image-resize plan

**Goal:** Thumbnails in acme-app are resized on upload, so the gallery loads small files.

## Global Constraints

- Demo names only; fixture paths under `C:\work\acme-app`.
- `npm run check` stays green after every task.

### Task 1: Resize

**Agent:** implementer Opus medium. Reviews: spec-reviewer, code-reviewer.

**Decision for you:** thumbnails are 320 px wide; another width is a one-line change before Plan Go.

**Files:** Modify `src/upload/resize.ts`. Test `src/upload/resize.test.ts`.

- [ ] **Step 1: Write the failing test** `resize keeps the aspect ratio`: a 400 × 200 image at width 100 is 100 × 50.
- [ ] **Step 2: Implement** `resize` with the scale from the target width:

      export function resize(image: Image, width: number): Image {
        const scale = width / image.width;
        return scaleImage(image, scale);
      }

### Task 2: Docs

**Agent:** implementer Sonnet medium. Reviews: spec-reviewer.

**Files:** Modify `docs/upload.md`.

- [ ] **Step 1: Document** the new thumbnail width in `docs/upload.md` and commit `docs: thumbnail width`.

## Risks

- The aspect ratio drifts on resize; the test of Task 1, Step 1 pins it.
