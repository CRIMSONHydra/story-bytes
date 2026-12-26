/**
 * Shared API types (M4). Central home for cross-component response shapes so per-file duplicates can
 * be replaced by these. Mirrors the backend's error envelope and the users/profiles resources.
 */

/** Backend error envelope: `{ error: { code, message, details?, requestId } }`. */
export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

export interface User {
  userId: string;
  displayName: string;
  avatarColor: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UserList {
  users: User[];
}

/** `GET`/`PUT /api/stories/:storyId/progress`. */
export interface ReadingPosition {
  storyId: string;
  /** null: no progress recorded. -1: nothing read. */
  currentChapterOrder: number | null;
  furthestChapterOrder: number | null;
  currentChapterTitle: string | null;
  /** @deprecated Same as furthestChapterOrder. */
  lastChapterOrder: number | null;
  lastChapterTitle: string | null;
  updatedAt: string | null;
}
