import type { FastifyInstance } from 'fastify';
import {
  getProject,
  listProjects,
  addProject,
  updateProject,
  deleteProject,
  setActiveProject,
  validateProjectPath,
} from '../projects/store.js';
import {
  listWorktrees,
  listBranches,
  addWorktree,
  removeWorktree,
  pruneWorktrees,
  setWorktreeLock,
} from '../projects/worktrees.js';
import { retargetProjectRoot } from '../harness/host/manifest.js';

export function registerProjectRoutes(app: FastifyInstance): void {
  // List all projects with the active ID
  app.get('/api/admin/projects', async () => {
    const data = listProjects();
    return {
      status: 'ok',
      activeId: data.activeId,
      projects: data.projects,
    };
  });

  // Validate a path without adding it
  app.post('/api/admin/projects/validate-path', async (req, reply) => {
    const body = (req.body || {}) as { path?: string };
    if (!body.path || typeof body.path !== 'string') {
      reply.code(400);
      return { status: 'error', code: 'bad_request', message: 'path is required' };
    }
    const check = validateProjectPath(body.path);
    if (!check.ok) {
      reply.code(400);
      return { status: 'error', code: 'invalid_path', message: check.message };
    }
    return { status: 'ok', resolved: check.resolved };
  });

  // Add a new project
  app.post('/api/admin/projects', async (req, reply) => {
    const body = (req.body || {}) as { name?: unknown; path?: unknown };
    if (typeof body.name !== 'string' || typeof body.path !== 'string' || !body.name.trim() || !body.path.trim()) {
      reply.code(400);
      return { status: 'error', code: 'bad_request', message: 'name and path are required' };
    }

    const result = addProject({ name: body.name, path: body.path });
    if (!result.ok) {
      reply.code(400);
      return { status: 'error', code: 'failed', message: result.message };
    }

    return { status: 'ok', project: result.project };
  });

  // Update a project
  app.put('/api/admin/projects/:id', async (req, reply) => {
    const params = req.params as { id: string };
    const raw = (req.body || {}) as { name?: unknown; path?: unknown };
    if (
      (raw.name !== undefined && typeof raw.name !== 'string') ||
      (raw.path !== undefined && typeof raw.path !== 'string')
    ) {
      reply.code(400);
      return { status: 'error', code: 'bad_request', message: 'name and path must be strings' };
    }
    const body = {
      ...(raw.name !== undefined ? { name: raw.name as string } : {}),
      ...(raw.path !== undefined ? { path: raw.path as string } : {}),
    };

    const before = getProject(params.id);
    const result = updateProject(params.id, body);
    if (!result.ok) {
      reply.code(400);
      return { status: 'error', code: 'failed', message: result.message };
    }
    // A moved project keeps its tracked copies: rewrite their attribution and locations so they do
    // not read as missing after the folder was renamed.
    if (before && before.path !== result.project.path) {
      retargetProjectRoot(before.path, result.project.path);
    }

    return { status: 'ok', project: result.project };
  });

  // Delete a project. Deliberately NOT a cascade: the directory still exists, the manifest still
  // names the real copies, and uninstalling is an explicit per-artifact operation (ADR-0015 §D5).
  // Re-adding the same path picks its project-scope copies back up unchanged.
  app.delete('/api/admin/projects/:id', async (req, reply) => {
    const params = req.params as { id: string };
    const result = deleteProject(params.id);
    if (!result.ok) {
      reply.code(404);
      return { status: 'error', code: 'not_found', message: result.message };
    }

    return { status: 'ok' };
  });

  // Set the active project
  app.post('/api/admin/projects/active', async (req, reply) => {
    const body = (req.body || {}) as { id?: string | null };
    const targetId = body.id === undefined ? null : body.id;

    const result = setActiveProject(targetId);
    if (!result.ok) {
      reply.code(400);
      return { status: 'error', code: 'failed', message: result.message };
    }

    return { status: 'ok', activeId: result.activeId };
  });

  // ---- Worktrees ------------------------------------------------------------------------------
  // Read + CRUD over `git worktree`, derived live per request. Every route resolves the repo from
  // the PROJECT record, never from the request: the console only ever names a project id, and the
  // mutation module re-validates the target against a fresh listing.

  const projectOf = (id: string) => getProject(id);

  // Linked checkouts of the project's repository (main checkout included, `main: true`).
  app.get('/api/admin/projects/:id/worktrees', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = projectOf(id);
    if (!project) {
      reply.code(404);
      return { status: 'error', code: 'not_found', message: `project '${id}' not found` };
    }
    const data = await listWorktrees(project.path);
    return { status: 'ok', ...data };
  });

  // Local branches, for the create-worktree form. A non-git project answers 400 with git's reason.
  app.get('/api/admin/projects/:id/branches', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = projectOf(id);
    if (!project) {
      reply.code(404);
      return { status: 'error', code: 'not_found', message: `project '${id}' not found` };
    }
    const data = await listBranches(project.path);
    if (!data.ok) {
      reply.code(400);
      return { status: 'error', code: 'git_failed', message: data.message };
    }
    return { status: 'ok', branches: data.branches };
  });

  app.post('/api/admin/projects/:id/worktrees', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { path?: unknown; branch?: unknown; createBranch?: unknown; baseRef?: unknown };
    if (typeof body.path !== 'string' || typeof body.branch !== 'string' || !body.path.trim() || !body.branch.trim()) {
      reply.code(400);
      return { status: 'error', code: 'bad_request', message: 'path and branch are required' };
    }
    if (body.createBranch !== undefined && typeof body.createBranch !== 'boolean') {
      reply.code(400);
      return { status: 'error', code: 'bad_request', message: 'createBranch must be a boolean' };
    }
    if (body.baseRef !== undefined && typeof body.baseRef !== 'string') {
      reply.code(400);
      return { status: 'error', code: 'bad_request', message: 'baseRef must be a string' };
    }
    const project = projectOf(id);
    if (!project) {
      reply.code(404);
      return { status: 'error', code: 'not_found', message: `project '${id}' not found` };
    }
    const result = await addWorktree(project.path, {
      path: body.path.trim(),
      branch: body.branch.trim(),
      createBranch: body.createBranch === true,
      baseRef: typeof body.baseRef === 'string' ? body.baseRef : undefined,
    });
    if (!result.ok) {
      reply.code(400);
      return { status: 'error', code: 'git_failed', message: result.message };
    }
    return { status: 'ok', worktrees: result.worktrees };
  });

  app.delete('/api/admin/projects/:id/worktrees', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { path?: unknown; force?: unknown };
    if (typeof body.path !== 'string' || !body.path.trim()) {
      reply.code(400);
      return { status: 'error', code: 'bad_request', message: 'path is required' };
    }
    if (body.force !== undefined && typeof body.force !== 'boolean') {
      reply.code(400);
      return { status: 'error', code: 'bad_request', message: 'force must be a boolean' };
    }
    const project = projectOf(id);
    if (!project) {
      reply.code(404);
      return { status: 'error', code: 'not_found', message: `project '${id}' not found` };
    }
    const result = await removeWorktree(project.path, body.path, body.force === true);
    if (!result.ok) {
      // `dirty` is a state-dependent refusal the console answers with an explicit force retry.
      reply.code(result.code === 'dirty' ? 409 : 400);
      return { status: 'error', code: result.code ?? 'git_failed', message: result.message };
    }
    return { status: 'ok', worktrees: result.worktrees };
  });

  app.post('/api/admin/projects/:id/worktrees/prune', async (req, reply) => {
    const { id } = req.params as { id: string };
    const project = projectOf(id);
    if (!project) {
      reply.code(404);
      return { status: 'error', code: 'not_found', message: `project '${id}' not found` };
    }
    const result = await pruneWorktrees(project.path);
    if (!result.ok) {
      reply.code(400);
      return { status: 'error', code: 'git_failed', message: result.message };
    }
    return { status: 'ok', worktrees: result.worktrees };
  });

  app.post('/api/admin/projects/:id/worktrees/lock', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { path?: unknown; locked?: unknown };
    if (typeof body.path !== 'string' || !body.path.trim() || typeof body.locked !== 'boolean') {
      reply.code(400);
      return { status: 'error', code: 'bad_request', message: 'path and locked are required' };
    }
    const project = projectOf(id);
    if (!project) {
      reply.code(404);
      return { status: 'error', code: 'not_found', message: `project '${id}' not found` };
    }
    const result = await setWorktreeLock(project.path, body.path, body.locked);
    if (!result.ok) {
      reply.code(400);
      return { status: 'error', code: 'git_failed', message: result.message };
    }
    return { status: 'ok', worktrees: result.worktrees };
  });
}

