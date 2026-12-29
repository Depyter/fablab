/** User-facing labels for each moderation category returned by the OpenAI Moderation API. */
export const MODERATION_CATEGORY_LABELS: Record<string, string> = {
  harassment: "harassing content",
  "harassment/threatening": "threatening harassment",
  hate: "hateful content",
  "hate/threatening": "threatening hate",
  illicit: "illicit content",
  "illicit/violent": "violent illicit content",
  "self-harm": "self-harm content",
  "self-harm/instructions": "self-harm instructions",
  "self-harm/intent": "self-harm intent",
  sexual: "sexual content",
  "sexual/minors": "sexual content involving minors",
  violence: "violent content",
  "violence/graphic": "graphic violence",
};

// ---------------------------------------------------------------------------
// File validation constants
// ---------------------------------------------------------------------------

export const FILE_CATEGORIES: Record<string, string[]> = {
  Images: [
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/bmp",
    "image/tiff",
    "image/avif",
    "image/svg+xml",
    "image/x-icon",
  ],
  Videos: [
    "video/mp4",
    "video/webm",
    "video/quicktime",
    "video/x-msvideo",
    "video/x-matroska",
  ],
  "3D / CAD": [
    "model/stl",
    "model/obj",
    "model/gltf-binary",
    "model/gltf+json",
    "application/vnd.ms-3mfdocument",
    "application/step",
  ],
  "Design & Documents": [
    "application/pdf",
    "image/vnd.dxf",
    "image/vnd.dwg",
    "application/postscript",
    "image/vnd.adobe.photoshop",
  ],
};

export const ALLOWED_MIME_TYPES = new Set(
  Object.values(FILE_CATEGORIES).flat(),
);

/** 100 MB hard limit per file. */
export const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;
