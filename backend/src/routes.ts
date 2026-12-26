/**
 * API route definitions.
 * All routes are prefixed with '/api' when mounted in app.ts
 */

import { Router } from 'express';
import { handleChat } from './controllers/chat';
import { handleGetStories, handleGetStory } from './controllers/stories';
import { handleGetChapters, handleGetChapter } from './controllers/chapters';
import { handleSummarize } from './controllers/summary';
import { handleGetRecap } from './controllers/recap';
import { handleGetStoryGraph, handleSearchEntities, handleGetEntity, handleGetThreads } from './controllers/graph';
import { handleGetAssetImage, handleGetStoryImage } from './controllers/assets';
import { handleGetProgress, handleUpdateProgress } from './controllers/progress';
import { handleAdminGetStories, handleAdminDeleteStory, handleAdminIngest, handleGetSeries, handleGetTrace, handleBackfillStory, handleAdminUpdateStory } from './controllers/admin';
import { handleListUsers, handleGetUser, handleCreateUser, handleUpdateUser, handleDeleteUser } from './controllers/users';
import { handleGetJob, handleListJobs, handleCancelJob, handleConfirmJob } from './controllers/jobs';
import { handleGetUsage } from './controllers/usage';
import {
  handleListChaptersAdmin, handleUpdateChapter, handleDeleteChapter,
  handleReorderChapters, handleAppendChapter, handleEstimateAppend,
} from './controllers/chapterAdmin';
import { handleGetCast, handleGenerateEntityImage, handleServeGeneratedImage } from './controllers/images';
import { handleSubmitTheory, handleGetSubmission, handleListSubmissions } from './controllers/theories';
import { handleSignup, handleLogin, handleLogout, handleMe, handleAuthConfig } from './controllers/auth';
import { bindAccount } from './middleware/auth';
import { registerStoryAccess } from './middleware/storyAccess';
import { upload } from './middleware/upload';
import { adminAuth, ownerAuth } from './middleware/adminAuth';
import { costlyGetGuard } from './middleware/originGuard';
import { chatLimiter, ingestLimiter, llmLimiter, loginLimiter, signupLimiter } from './middleware/rateLimits';
import { asyncHandler } from './middleware/errors';
import { getSeriesChapters } from './services/db';

const router = Router();

/** Mounted at /api/auth, the only API routes reachable without a session. */
export const authRoutes = Router();
authRoutes.post('/signup', signupLimiter, handleSignup);
authRoutes.post('/login', loginLimiter, handleLogin);
authRoutes.post('/logout', handleLogout);
authRoutes.get('/me', handleMe);
authRoutes.get('/config', handleAuthConfig);

// Another account's story, chapter, entity, asset, image, submission or job answers 404.
registerStoryAccess(router);

// `llmLimiter` is one shared budget for the routes below that spend model tokens, chat aside: per
// account when signed in, else per IP.

// Stories
router.get('/stories', handleGetStories);
router.get('/stories/:storyId', handleGetStory);
router.get('/stories/:storyId/chapters', handleGetChapters);

// Chapters
router.get('/chapters/:chapterId', handleGetChapter);

// `ownerAuth`: ADMIN_TOKEN in local mode; in accounts mode any account, on its own library only.

// Chapter management (M13) — mutations gated (append incurs embedding cost); list/estimate open.
router.get('/stories/:storyId/chapters/manage', handleListChaptersAdmin);
router.post('/stories/:storyId/chapters/estimate', llmLimiter, handleEstimateAppend);
router.post('/stories/:storyId/chapters', ownerAuth, llmLimiter, handleAppendChapter);
router.post('/stories/:storyId/chapters/reorder', ownerAuth, handleReorderChapters);
router.patch('/chapters/:chapterId', ownerAuth, handleUpdateChapter);
router.delete('/chapters/:chapterId', ownerAuth, handleDeleteChapter);

// Chat (RAG) — rate-limited (each call fans out to embedding + model inference)
router.post('/chat', chatLimiter, handleChat);

// Fan-theory submissions (M19) — paste → async classify (spoiler-scoped) → 202 + poll
router.post('/stories/:storyId/theories', llmLimiter, handleSubmitTheory);
router.get('/stories/:storyId/theories', handleListSubmissions);
router.get('/theories/:submissionId', handleGetSubmission);

// Summarization (Phase 4)
router.post('/stories/:storyId/summarize', llmLimiter, handleSummarize);

// Recap — catch-me-up composition with opt-in foreshadowing emphasis (Improvement Plan §2.12, §2.14)
router.get('/stories/:storyId/recap', costlyGetGuard, llmLimiter, handleGetRecap);

// Character images (M17) — upToChapter required; unrevealed entity 404s. Generation is gated (cost).
router.get('/stories/:storyId/cast', handleGetCast);
router.post('/stories/:storyId/entities/:entityId/image', ownerAuth, handleGenerateEntityImage);
router.get('/generated-images/:imageId', handleServeGeneratedImage);

// Knowledge graph (M15) — upToChapter required on all; spoiler-gated
router.get('/stories/:storyId/graph', handleGetStoryGraph);
router.get('/stories/:storyId/entities', handleSearchEntities);
router.get('/entities/:entityId', handleGetEntity);
router.get('/stories/:storyId/threads', handleGetThreads);

// Assets (Phase 5)
router.get('/assets/:assetId/image', handleGetAssetImage);
router.get('/stories/:storyId/image', handleGetStoryImage);

// Series chapters (cross-volume spoiler selector)
router.get('/stories/:storyId/series-chapters', asyncHandler(async (req, res) => {
  const data = await getSeriesChapters(req.params.storyId as string);
  res.json(data);
}));

// Reading Progress (Phase 5)
router.get('/stories/:storyId/progress', handleGetProgress);
router.put('/stories/:storyId/progress', handleUpdateProgress);

// Users / profiles (M4)
router.get('/users', handleListUsers);
router.post('/users', handleCreateUser);
router.get('/users/:userId', handleGetUser);
router.put('/users/:userId', handleUpdateUser);
router.delete('/users/:userId', handleDeleteUser);

// Series
router.get('/series', handleGetSeries);

// Jobs (M5) — async ingestion status. Reading a job by id is open (the admin UI polls it); the
// admin job list + cancel are gated.
router.get('/jobs/:jobId', handleGetJob);
router.get('/admin/jobs', ownerAuth, handleListJobs);
router.post('/admin/jobs/:cancelJobId/cancel', ownerAuth, handleCancelJob);
router.post('/admin/jobs/:jobId/confirm', ownerAuth, handleConfirmJob);

// Library administration — ADMIN_TOKEN in local mode (no-op in dev if unset), the owner in accounts
// mode. Traces are for administrators.
router.get('/admin/stories', ownerAuth, handleAdminGetStories);
router.patch('/admin/stories/:storyId', ownerAuth, handleAdminUpdateStory);
router.delete('/admin/stories/:storyId', ownerAuth, handleAdminDeleteStory);
router.post('/admin/ingest', ownerAuth, ingestLimiter, upload.single('file'), bindAccount, handleAdminIngest);
router.get('/admin/traces/:traceId', adminAuth, handleGetTrace);
router.get('/admin/usage', ownerAuth, handleGetUsage);
router.post('/admin/stories/:storyId/backfill', ownerAuth, llmLimiter, handleBackfillStory);

export default router;
