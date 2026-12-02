// D:\Ashish_P\AI-Tools\custom-OCT\server\server.js
// Secure Local HTTP & WebSocket Server for Agent Workbench

import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { WebSocketServer, WebSocket } from 'ws';
import { TerminalManager, TerminalInstanceError } from './terminal_manager.js';
import { ProfileValidationError } from './terminal_profiles.js';
import { WorkStore } from './work_store.js';
import { WorkDispatcher } from './work_dispatcher.js';
import { TaskCoordinatorService } from './task_coordinator_service.js';
import { IntercomService, TaskSecurityError } from './intercom_service.js';
import { WorkspaceAuthorizationService } from './workspace_authorization.js';
import { logger } from './logger.js';

function openWindowsFolderPicker() {
  return new Promise((resolve, reject) => {
    const psCmd = `Add-Type -AssemblyName System.Windows.Forms; $dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = 'Select Working Project Directory'; $dialog.ShowNewFolderButton = $true; if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }`;
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psCmd], {
      windowsHide: false
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', d => stdout += d.toString());
    child.stderr.on('data', d => stderr += d.toString());

    child.on('close', (code) => {
      if (code === 0) {
        const selected = stdout.trim();
        resolve(selected || null);
      } else {
        reject(new Error(stderr || `PowerShell exited with code ${code}`));
      }
    });

    child.on('error', reject);
  });
}

export class WorkbenchServer {
  constructor({
    cwd,
    port = 0,
    allowHeadless = null,
    profileStorePath = null,
    dbPath = null,
    agentApproval = null,
    queueMode = true,
    resumeInterrupted = true,
    dispatch = true
  }) {
    this.cwd = cwd;
    this.port = port;
    // Legacy direct (headless) single-agent execution is disabled by default: it spawns hidden
    // background model clients, which violates the visible-session architecture. Only the
    // legacy live-model acceptance suites opt in explicitly.
    this.allowHeadless = allowHeadless !== null
      ? !!allowHeadless
      : process.env.WORKBENCH_ALLOW_LEGACY_HEADLESS === '1';
    this.server = null;
    this.wssTerminals = null;
    this.wssEvents = null;
    this.sessionToken = crypto.randomBytes(24).toString('hex');
    this.publicDir = path.join(cwd, 'public');

    // Durable local work store. The launcher passes data/orchedev.db; without a path it is in-memory
    // (tests and throwaway instances never touch the real queue).
    this.store = new WorkStore({ dbPath: dbPath || process.env.WORKBENCH_DB_PATH || ':memory:' });
    this.agentApprovalOverride = agentApproval; // 'auto' | 'required' | null (use stored setting)
    this.queueMode = !!queueMode;
    this.resumeInterrupted = !!resumeInterrupted;
    this.dispatchOptions = dispatch;
    this.dispatcher = null;

    this.terminalManager = new TerminalManager({ cwd, profileStorePath, store: this.store });
    this.coordinatorService = null;
    this.workspaceAuth = new WorkspaceAuthorizationService({ baseCwd: cwd });
    this.intercomService = null;
    this.currentProjectCwd = cwd;
    this.eventSockets = new Set();
    this.allocatedPort = null;
  }

  async start() {
    this.coordinatorService = new TaskCoordinatorService({
      cwd: this.cwd,
      eventBroadcaster: (type, payload) => this.broadcastEvent(type, payload)
    });

    this.intercomService = new IntercomService({
      cwd: this.cwd,
      eventBroadcaster: (type, payload) => this.broadcastEvent(type, payload),
      workspaceAuth: this.workspaceAuth,
      store: this.store,
      queueMode: this.queueMode,
      resumeInterrupted: this.resumeInterrupted,
      approvalPolicy: () => this.getAgentApproval()
    });

    if (this.dispatchOptions) {
      this.dispatcher = new WorkDispatcher({
        intercom: this.intercomService,
        terminalManager: this.terminalManager,
        store: this.store,
        broadcast: (type, payload) => this.broadcastEvent(type, payload),
        options: typeof this.dispatchOptions === 'object' ? this.dispatchOptions : {}
      });
      this.dispatcher.start();
    }

    this.server = http.createServer((req, res) => this._handleHttp(req, res));

    // Create distinct WebSocket servers for terminals and events
    this.wssTerminals = new WebSocketServer({ noServer: true });
    this.wssEvents = new WebSocketServer({ noServer: true });

    this._setupWebSocketHandlers();

    this.server.on('upgrade', (req, socket, head) => this._handleUpgrade(req, socket, head));

    return new Promise((resolve, reject) => {
      // Bind strictly to 127.0.0.1 (loopback only)
      this.server.listen(this.port, '127.0.0.1', () => {
        this.allocatedPort = this.server.address().port;
        this.terminalManager.setWorkbenchConnection({
          port: this.allocatedPort,
          sessionToken: this.sessionToken
        });
        for (const id of ['claude', 'gemini']) {
          try {
            this.terminalManager.getTerminalConfig(id);
          } catch (err) {
            logger.warn('TERMINAL:PREPARE_SKIPPED', `Could not pre-prepare ${id} MCP configuration: ${err.message}`);
          }
        }
        console.log(`[WorkbenchServer] Listening strictly on 127.0.0.1:${this.allocatedPort}`);
        resolve({
          port: this.allocatedPort,
          sessionToken: this.sessionToken
        });
      });

      this.server.on('error', reject);
    });
  }

  broadcastEvent(type, payload) {
    const msg = JSON.stringify({ type, payload, timestamp: Date.now() });
    for (const ws of this.eventSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(msg);
      }
    }
  }

  /**
   * When the workbench itself kills a terminal, its MCP bridge is force-killed too and cannot
   * send a clean disconnect. Mark the peer offline right away so a replacement session can
   * register immediately (instead of hitting ERR_SESSION_CONFLICT for ~15s).
   */
  _releaseAgentPeer(agentId, reason) {
    if (!this.intercomService) return;
    const peer = this.intercomService.activePeers.get(agentId);
    if (!peer || peer.status === 'OFFLINE') return;
    try {
      this.intercomService.disconnectAgent({ agentId, sessionId: peer.sessionId });
      logger.info('INTERCOM:PEER_RELEASED', `Released MCP peer '${agentId}' (${reason})`, { agentId, reason });
    } catch (e) {
      logger.warn('INTERCOM:PEER_RELEASE_WARN', `Could not release MCP peer '${agentId}': ${e.message}`);
    }
  }

  getAgentApproval() {
    if (this.agentApprovalOverride === 'auto' || this.agentApprovalOverride === 'required') return this.agentApprovalOverride;
    const v = this.store.getSetting('agentApproval', 'auto');
    return v === 'required' ? 'required' : 'auto';
  }

  getSettings() {
    return {
      agentApproval: this.getAgentApproval(),
      agentApprovalLocked: !!this.agentApprovalOverride,
      dbPath: this.store.dbPath,
      persistent: !this.store.isMemory
    };
  }

  _json(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  _isTokenValid(token) {
    if (!token || typeof token !== 'string' || typeof this.sessionToken !== 'string') return false;
    const candBuf = Buffer.from(token.trim());
    const sessBuf = Buffer.from(this.sessionToken);
    if (candBuf.length !== sessBuf.length) return false;
    return crypto.timingSafeEqual(candBuf, sessBuf);
  }

  _isOriginValid(origin, isWebSocket = false) {
    if (!origin) {
      // Browser WebSockets MUST supply an Origin header; reject missing Origin on WebSockets
      return !isWebSocket;
    }
    try {
      const u = new URL(origin);
      const isLoopbackHost = (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
      const isMatchingPort = Number(u.port) === this.allocatedPort;
      return isLoopbackHost && isMatchingPort;
    } catch (e) {
      return false;
    }
  }

  _isAuthenticated(req) {
    const headerToken = req.headers['x-session-token'];
    if (this._isTokenValid(headerToken)) return true;

    const auth = req.headers['authorization'];
    if (auth && typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return this._isTokenValid(auth.slice(7));
    }

    return false;
  }

  _handleUpgrade(req, socket, head) {
    const origin = req.headers['origin'];
    if (!this._isOriginValid(origin, true)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const parsedUrl = new URL(req.url, `http://127.0.0.1:${this.allocatedPort}`);
    const pathname = parsedUrl.pathname;

    // Check Sec-WebSocket-Protocol for token or allow initial auth message
    let protocolToken = null;
    const protocols = req.headers['sec-websocket-protocol'];
    if (protocols) {
      const parts = protocols.split(',').map(s => s.trim());
      for (const p of parts) {
        if (p.startsWith('token.')) {
          protocolToken = p.slice(6);
        }
      }
    }

    const isProtoAuthed = this._isTokenValid(protocolToken);

    if (pathname === '/ws/terminals' || pathname === '/ws/terminal') {
      this.wssTerminals.handleUpgrade(req, socket, head, (ws) => {
        ws.authenticated = isProtoAuthed;
        ws.terminalId = (parsedUrl.searchParams.get('id') || 'claude').toLowerCase();
        this.wssTerminals.emit('connection', ws, req);
      });
    } else if (pathname === '/ws/events') {
      this.wssEvents.handleUpgrade(req, socket, head, (ws) => {
        ws.authenticated = isProtoAuthed;
        this.wssEvents.emit('connection', ws, req);
      });
    } else {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }
  }

  _setupWebSocketHandlers() {
    // 1. Events WebSocket
    this.wssEvents.on('connection', (ws) => {
      let authTimer = null;

      if (!ws.authenticated) {
        // Allow 3 seconds for initial auth packet
        authTimer = setTimeout(() => {
          if (!ws.authenticated) {
            ws.close(4001, 'Authentication timeout');
          }
        }, 3000);
      } else {
        this.eventSockets.add(ws);
      }

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString());
          if (msg.type === 'auth') {
            if (msg.token === this.sessionToken) {
              ws.authenticated = true;
              if (authTimer) clearTimeout(authTimer);
              this.eventSockets.add(ws);
              ws.send(JSON.stringify({ type: 'auth_success', persistence: 'SESSION_ONLY' }));
            } else {
              ws.close(4003, 'Invalid token');
            }
          }
        } catch (e) {}
      });

      ws.on('close', () => {
        if (authTimer) clearTimeout(authTimer);
        this.eventSockets.delete(ws);
      });
    });

    // 2. Terminals WebSocket
    this.wssTerminals.on('connection', (ws) => {
      const terminalId = ws.terminalId;
      let authTimer = null;
      let currentDataHandler = null;
      let currentExitHandler = null;
      let isAttached = false;

      const setupPtyForwarding = () => {
        if (isAttached) return;
        isAttached = true;

        currentDataHandler = (output) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'output', data: output }));
          }
        };

        currentExitHandler = (exitCode, signal) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'exit', exitCode, signal }));
          }
          this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        };

        // Start or attach to existing terminal with scrollback replay
        try {
          this.terminalManager.startTerminal(terminalId, { cols: 80, rows: 24 }, currentDataHandler, currentExitHandler);
        } catch (err) {
          isAttached = false;
          logger.error('TERMINAL:START_FAILED', `Failed to start terminal '${terminalId}': ${err.message}`, {
            terminalId,
            error: err.message
          });
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'error', message: err.message, code: err.code || 'ERR_TERMINAL_START' }));
            ws.close(4004, 'Terminal unavailable');
          }
          currentDataHandler = null;
          currentExitHandler = null;
        }
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
      };

      if (!ws.authenticated) {
        authTimer = setTimeout(() => {
          if (!ws.authenticated) {
            ws.close(4001, 'Authentication timeout');
          }
        }, 3000);
      } else {
        setupPtyForwarding();
      }

      ws.on('message', (msgData) => {
        try {
          const msg = JSON.parse(msgData.toString());
          if (msg.type === 'auth') {
            if (msg.token === this.sessionToken) {
              ws.authenticated = true;
              if (authTimer) clearTimeout(authTimer);
              if (!isAttached) {
                setupPtyForwarding();
              }
            } else {
              ws.close(4003, 'Invalid token');
            }
            return;
          }

          if (!ws.authenticated) return;

          if (msg.type === 'input' && typeof msg.data === 'string') {
            if (!isAttached) return;
            this.terminalManager.write(terminalId, msg.data);
          } else if (msg.type === 'resize' && msg.cols && msg.rows) {
            this.terminalManager.resize(terminalId, msg.cols, msg.rows);
          }
        } catch (e) {}
      });

      ws.on('close', () => {
        if (authTimer) clearTimeout(authTimer);
        if (currentDataHandler || currentExitHandler) {
          this.terminalManager.detachListener(terminalId, currentDataHandler, currentExitHandler);
        }
      });
    });
  }

  async _handleHttp(req, res) {
    const rawUrl = req.url || '';
    if (rawUrl.includes('..') || /%2e%2e/i.test(rawUrl)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden: Path Traversal Denied');
    }

    const origin = req.headers['origin'];
    if (origin && !this._isOriginValid(origin)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden: Invalid Origin');
    }

    const parsedUrl = new URL(req.url, `http://127.0.0.1:${this.allocatedPort}`);
    const pathname = parsedUrl.pathname;

    // REST API handling
    if (pathname.startsWith('/api/')) {
      return this._handleRestApi(req, res, pathname, parsedUrl);
    }

    // Static Assets serving
    return this._serveStatic(req, res, pathname);
  }

  async _handleRestApi(req, res, pathname, parsedUrl) {
    // Health endpoint is public for loopback probe
    if (pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', uptime: process.uptime() }));
    }

    // All other /api/ endpoints require valid session token
    if (!this._isAuthenticated(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Unauthorized: Invalid or missing X-Session-Token' }));
    }

    // 1. Session verification
    if (pathname === '/api/session/verify' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        authenticated: true,
        persistence: 'SESSION_ONLY',
        projectCwd: this.currentProjectCwd,
        appDir: this.cwd,
        allowedRoots: this.workspaceAuth ? this.workspaceAuth.getAllowedRoots() : [this.cwd],
        terminals: this.terminalManager.getAllStatuses(),
        settings: this.getSettings()
      }));
    }

    // Workspace Project Directory Endpoints
    if (pathname === '/api/workspace' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        projectCwd: this.currentProjectCwd,
        appDir: this.cwd,
        allowedRoots: this.workspaceAuth ? this.workspaceAuth.getAllowedRoots() : [this.cwd]
      }));
    }

    if (pathname === '/api/workspace/select' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const rawPath = data.path;
        if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.includes('%00')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Valid directory path is required without null bytes' }));
        }
        const resolved = path.resolve(rawPath);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `Directory does not exist or is inaccessible: ${resolved}` }));
        }

        const realResolved = fs.realpathSync(resolved);
        this.workspaceAuth.addAllowedRoot(realResolved);
        if (this.intercomService) {
          this.intercomService.addAllowedRoot(realResolved);
        }
        this.currentProjectCwd = realResolved;
        this.terminalManager.setProjectCwd(realResolved);
        this.coordinatorService.setProjectCwd(realResolved);
        this.broadcastEvent('workspace_changed', { projectCwd: realResolved });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ projectCwd: realResolved }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/workspace/browse' && req.method === 'POST') {
      try {
        const selectedPath = await openWindowsFolderPicker();
        if (!selectedPath) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ cancelled: true, projectCwd: this.currentProjectCwd }));
        }

        const resolved = path.resolve(selectedPath);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: `Selected directory is invalid: ${resolved}` }));
        }

        const realResolved = fs.realpathSync(resolved);
        this.workspaceAuth.addAllowedRoot(realResolved);
        if (this.intercomService) {
          this.intercomService.addAllowedRoot(realResolved);
        }
        this.currentProjectCwd = realResolved;
        this.terminalManager.setProjectCwd(realResolved);
        this.coordinatorService.setProjectCwd(realResolved);
        this.broadcastEvent('workspace_changed', { projectCwd: realResolved });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ projectCwd: realResolved }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 2. Terminal profiles (plug-and-play presets + persisted custom profiles)
    if (pathname === '/api/terminal-profiles' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ profiles: this.terminalManager.profileStore.list() }));
    }

    if (pathname === '/api/terminal-profiles' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res, 65536);
        const data = JSON.parse(body);
        const profile = this.terminalManager.profileStore.add(data);
        this.broadcastEvent('terminal_profiles', { profiles: this.terminalManager.profileStore.list() });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ profile }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: e.code || 'ERR_INVALID_PROFILE' }));
      }
    }

    const profileDeleteMatch = pathname.match(/^\/api\/terminal-profiles\/([a-z0-9-]+)$/);
    if (profileDeleteMatch && req.method === 'DELETE') {
      try {
        const removed = this.terminalManager.profileStore.remove(profileDeleteMatch[1]);
        if (!removed) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Profile not found' }));
        }
        this.broadcastEvent('terminal_profiles', { profiles: this.terminalManager.profileStore.list() });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ removed: true }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: e.code }));
      }
    }

    // 3. Terminals status
    if (pathname === '/api/terminals' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(this.terminalManager.getAllStatuses()));
    }

    // 3a. Open a new terminal instance from a profile (spawned when its tab connects)
    if (pathname === '/api/terminals' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res, 65536);
        const data = JSON.parse(body || '{}');
        const instance = this.terminalManager.createInstance({
          profileId: typeof data.profileId === 'string' ? data.profileId.trim().toLowerCase() : '',
          label: data.label
        });
        const status = this.terminalManager.getStatus(instance.id);
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(status));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        const code = e instanceof TerminalInstanceError ? e.status : 400;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: e.code || 'ERR_INVALID_PARAMETERS' }));
      }
    }

    // 3b. Close (terminate + remove) a non-primary terminal instance
    const termDeleteMatch = pathname.match(/^\/api\/terminals\/([a-z0-9-]+)$/);
    if (termDeleteMatch && req.method === 'DELETE') {
      const termId = termDeleteMatch[1];
      try {
        await this.terminalManager.removeInstance(termId);
        this._releaseAgentPeer(termId, 'Terminal closed by user');
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ removed: true, id: termId }));
      } catch (e) {
        const code = e instanceof TerminalInstanceError ? e.status : 400;
        res.writeHead(code, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message, code: e.code }));
      }
    }

    // 3c. Terminal lifecycle control
    const termActionMatch = pathname.match(/^\/api\/terminals\/([a-zA-Z0-9_-]+)\/(start|restart|terminate)$/);
    if (termActionMatch && req.method === 'POST') {
      const termId = termActionMatch[1].toLowerCase();
      const action = termActionMatch[2];

      if (!this.terminalManager.hasInstance(termId)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `Unknown terminal '${termId}'`, code: 'ERR_UNKNOWN_TERMINAL' }));
      }

      try {
        logger.info('API:TERMINAL_ACTION_REQUEST', `Terminal ${termId} action requested: ${action}`, {
          terminalId: termId,
          action,
          currentProjectCwd: this.currentProjectCwd
        });

        if (action === 'start') {
          this.terminalManager.startTerminal(termId);
        } else if (action === 'restart') {
          this._releaseAgentPeer(termId, 'Terminal restarted by user');
          await this.terminalManager.restartTerminal(termId);
        } else if (action === 'terminate') {
          await this.terminalManager.terminate(termId);
          this._releaseAgentPeer(termId, 'Terminal terminated by user');
        }

        const status = this.terminalManager.getStatus(termId);
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());

        logger.info('API:TERMINAL_ACTION_SUCCESS', `Terminal ${termId} action '${action}' completed. Status: ${status.status}, PID: ${status.pid}, CWD: ${status.cwd}`, {
          terminalId: termId,
          action,
          status
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(status));
      } catch (err) {
        logger.error('API:TERMINAL_ACTION_ERROR', `Terminal ${termId} action '${action}' failed: ${err.message}`, {
          terminalId: termId,
          action,
          error: err.message
        });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 4. Tasks API (Unified Intercom Delegation Pipeline with Single-Agent Support)
    if (pathname === '/api/tasks' && req.method === 'GET') {
      const allDelegations = this.intercomService.getAllDelegations();
      const coordTasks = this.coordinatorService ? this.coordinatorService.getAllTasks() : [];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        persistence: 'DURABLE',
        tasks: [...allDelegations, ...coordTasks]
      }));
    }

    if (pathname === '/api/tasks' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        if (!data.prompt || typeof data.prompt !== 'string' || !data.prompt.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'prompt is required' }));
        }

        // By default, all tasks route through Intercom delegation pipeline with human approval.
        // Direct headless execution is only triggered if requiresApproval is explicitly false or headless: true.
        const isIntercomDelegation = data.requiresApproval !== false && !data.headless;

        if (isIntercomDelegation) {
          let targetAgent = typeof data.targetAgent === 'string' && data.targetAgent.trim()
            ? data.targetAgent.trim().toLowerCase()
            : 'gemini';
          // Legacy alias: the removed headless workflow now routes to the visible Gemini session
          if (targetAgent === 'claude_gemini_workflow') targetAgent = 'gemini';
          const targetInstance = this.terminalManager.getInstance(targetAgent);
          if (!targetInstance || !targetInstance.integration || targetInstance.integration === 'none') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              error: 'ERR_UNKNOWN_TARGET_AGENT',
              message: `Target agent '${targetAgent}' is not an open agent terminal with workbench integration`
            }));
          }

          const task = this.intercomService.createDelegation({
            fromAgent: 'user',
            toAgent: targetAgent,
            plan: `User Task: ${data.prompt.trim()}`,
            instructions: data.prompt.trim(),
            cwd: data.cwd || this.currentProjectCwd,
            correlationId: data.correlationId,
            requiresApproval: true,
            approvalTimeoutMs: data.approvalTimeoutMs || data.timeoutMs || null,
            claimTimeoutMs: data.claimTimeoutMs || null,
            executionTimeoutMs: data.executionTimeoutMs || data.timeoutMs || null
          });

          res.writeHead(201, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            message: 'Task accepted into approval pipeline',
            task
          }));
        }

        // Direct single-agent execution (legacy; hidden background clients) — opt-in only
        if (!this.allowHeadless) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({
            error: 'ERR_HEADLESS_DISABLED',
            message: 'Direct headless execution is disabled. Tasks must go through the human approval pipeline to a visible terminal session.'
          }));
        }

        const task = this.coordinatorService.createTask({
          correlationId: data.correlationId,
          targetAgent: data.targetAgent,
          prompt: data.prompt,
          cwd: data.cwd || this.currentProjectCwd
        });

        const defaultTimeout = 45000;
        this.coordinatorService.dispatchTask(task, data.timeoutMs || defaultTimeout).catch((err) => {
          console.error(`[Task Execution Error ${task.correlationId}]`, err.message);
        });

        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          message: 'Task accepted and scheduled',
          task: this.coordinatorService.getTask(task.correlationId)
        }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        const statusCode = (e instanceof TaskSecurityError || e.name === 'TaskSecurityError' || e.code === 'ERR_CWD_NOT_AUTHORIZED' || e.code === 'ERR_SECURITY_VIOLATION') ? 403 : 400;
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.code || 'ERR_INVALID_PARAMETERS', message: e.message }));
      }
      return;
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)$/);
    if (taskMatch && req.method === 'GET') {
      const task = this.intercomService.getDelegation(taskMatch[1]) || (this.coordinatorService ? this.coordinatorService.getTask(taskMatch[1]) : null);
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Task not found' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(task));
    }

    const cancelMatch = pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)\/cancel$/);
    if (cancelMatch && req.method === 'POST') {
      try {
        const result = this.intercomService.cancelDelegation(cancelMatch[1], 'Cancelled by user via UI');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ cancelled: result.status === 'cancelled', ...result }));
      } catch (err) {
        // Fallback to coordinatorService cancel
        try {
          const cancelled = await this.coordinatorService.cancelTask(cancelMatch[1]);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ cancelled }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: err.message }));
        }
      }
    }

    // 4b. Work queue, advice and settings
    if (pathname === '/api/queue' && req.method === 'GET') {
      const status = this.dispatcher ? this.dispatcher.getStatus() : { workers: {}, pendingDeliveries: [] };
      return this._json(res, 200, { ...status, settings: this.getSettings() });
    }

    if (pathname === '/api/settings' && req.method === 'GET') {
      return this._json(res, 200, this.getSettings());
    }

    if (pathname === '/api/settings' && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res, 65536) || '{}');
        if (data.agentApproval !== undefined) {
          if (!['auto', 'required'].includes(data.agentApproval)) {
            return this._json(res, 400, { error: "agentApproval must be 'auto' or 'required'" });
          }
          this.store.setSetting('agentApproval', data.agentApproval);
        }
        const settings = this.getSettings();
        this.broadcastEvent('settings_changed', settings);
        return this._json(res, 200, settings);
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { error: e.message });
      }
    }

    const autoPickupMatch = pathname.match(/^\/api\/terminals\/([a-z0-9-]+)\/autopickup$/);
    if (autoPickupMatch && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res, 4096) || '{}');
        const enabled = this.terminalManager.setAutoPickup(autoPickupMatch[1], data.enabled !== false);
        this.broadcastEvent('terminal_status', this.terminalManager.getAllStatuses());
        return this._json(res, 200, { id: autoPickupMatch[1], autoPickup: enabled });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, e.status || 400, { error: e.message });
      }
    }

    if (pathname === '/api/intercom/advice/request' && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res));
        const request = this.intercomService.requestAdvice(data);
        return this._json(res, 200, { status: 'pending', request });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, e.name === 'TaskSecurityError' ? 403 : 400, { error: e.message, code: e.code });
      }
    }

    if (pathname === '/api/intercom/advice/wait' && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res));
        let closed = false;
        req.on('close', () => { closed = true; });
        const result = await this.intercomService.waitForAdvice(data.correlationId, Number(data.timeoutMs) || 60000);
        if (closed) return;
        return this._json(res, 200, result);
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { error: e.message, code: e.code });
      }
    }

    if (pathname === '/api/intercom/advice/answer' && req.method === 'POST') {
      try {
        const data = JSON.parse(await this._readBody(req, res));
        const task = this.intercomService.getDelegation(data.correlationId);
        if (!task) return this._json(res, 404, { error: 'Task not found' });
        // An agent may only answer for tasks it delegated; the human (UI) may answer any
        let answeredBy = 'human-ui';
        if (data.agentId) {
          if (data.agentId !== task.fromAgent) {
            return this._json(res, 403, { error: `Only '${task.fromAgent}' (the delegating agent) or the user can answer this question`, code: 'ERR_SECURITY_VIOLATION' });
          }
          answeredBy = data.agentId;
        }
        const request = this.intercomService.answerAdvice({ correlationId: data.correlationId, answer: data.answer, answeredBy });
        return this._json(res, 200, { status: 'answered', request, task: this.intercomService.getDelegation(data.correlationId) });
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        return this._json(res, 400, { error: e.message, code: e.code });
      }
    }

    const taskEventsMatch = pathname.match(/^\/api\/intercom\/tasks\/([a-zA-Z0-9_-]+)\/events$/);
    if (taskEventsMatch && req.method === 'GET') {
      return this._json(res, 200, {
        events: this.store.listEvents(taskEventsMatch[1]).map(e => ({ ...e })),
        deliveries: this.store.deliveriesForTask(taskEventsMatch[1]).map(d => ({ ...d }))
      });
    }

    // 5. Agent Intercom & MCP Bridge API
    if (pathname === '/api/intercom/peers' && req.method === 'GET') {
      const peers = this.intercomService.getPeers().map(peer => {
        const inst = this.terminalManager.getInstance(peer.agentId);
        return inst ? { ...peer, label: inst.label, profileId: inst.profileId, role: inst.role } : peer;
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(peers));
    }

    if (pathname === '/api/intercom/register' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const peer = this.intercomService.registerAgent(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'registered', peer }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, code: e.code }));
      }
      return;
    }

    if (pathname === '/api/intercom/heartbeat' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const ok = this.intercomService.recordHeartbeat(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: ok ? 'ok' : 'unrecognized_peer' }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/disconnect' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const ok = this.intercomService.disconnectAgent(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: ok ? 'disconnected' : 'not_found' }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/delegate' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const target = typeof data.toAgent === 'string' ? data.toAgent.trim().toLowerCase() : '';
        const targetInst = this.terminalManager.getInstance(target);
        const isKnownAgent = (targetInst && targetInst.integration !== 'none') || this.intercomService.activePeers.has(target);
        if (!isKnownAgent) {
          return this._json(res, 400, { error: `Unknown target agent '${data.toAgent}'. Use discover_peers to see agent IDs.`, code: 'ERR_UNKNOWN_TARGET_AGENT' });
        }
        data.toAgent = target;
        const task = this.intercomService.createDelegation(data);

        if (data.wait === false) {
          // Asynchronous delegation: queued now, report typed back into the parent terminal later
          const queue = this.intercomService.getInbox(task.toAgent);
          const position = queue.findIndex(t => t.correlationId === task.correlationId) + 1;
          return this._json(res, 200, {
            queued: true,
            correlationId: task.correlationId,
            state: task.state,
            toAgent: task.toAgent,
            position: position || null,
            activeTask: this.intercomService.getActiveTask(task.toAgent)?.correlationId || null,
            requiresApproval: task.state === 'APPROVAL_REQUESTED'
          });
        }

        const result = await this.intercomService.waitForCompletion(task.correlationId, data.timeoutMs);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/inbox' && req.method === 'GET') {
      const agentId = parsedUrl.searchParams.get('agentId') || 'gemini';
      const cwd = parsedUrl.searchParams.get('cwd') || null;
      const inbox = this.intercomService.getInbox(agentId, cwd);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(inbox));
    }

    if (pathname === '/api/intercom/approvals/pending' && req.method === 'GET') {
      const pending = this.intercomService.getPendingApprovals();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(pending));
    }

    const approveMatch = pathname.match(/^\/api\/intercom\/approvals\/([a-zA-Z0-9_-]+)\/approve$/);
    if (approveMatch && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = body ? JSON.parse(body) : {};
        const task = this.intercomService.approveDelegation({
          correlationId: approveMatch[1],
          editedInstructions: data.editedInstructions || null,
          approver: data.approver || 'human-ui'
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'approved', task }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    const rejectMatch = pathname.match(/^\/api\/intercom\/approvals\/([a-zA-Z0-9_-]+)\/reject$/);
    if (rejectMatch && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = body ? JSON.parse(body) : {};
        const task = this.intercomService.rejectDelegation({
          correlationId: rejectMatch[1],
          reason: data.reason || 'Rejected by user',
          rejecter: data.rejecter || 'human-ui'
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'rejected', task }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    const intercomCancelMatch = pathname.match(/^\/api\/intercom\/tasks\/([a-zA-Z0-9_-]+)\/cancel$/);
    if (intercomCancelMatch && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = body ? JSON.parse(body) : {};
        const result = this.intercomService.cancelDelegation({
          correlationId: intercomCancelMatch[1],
          reason: data.reason || 'Cancelled by user',
          actor: data.actor || 'human-ui'
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/tasks' && req.method === 'GET') {
      const allTasks = this.intercomService.getAllDelegations();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(allTasks));
    }

    const intercomTaskMatch = pathname.match(/^\/api\/intercom\/tasks\/([a-zA-Z0-9_-]+)$/);
    if (intercomTaskMatch && req.method === 'GET') {
      const task = this.intercomService.getDelegation(intercomTaskMatch[1]);
      if (!task) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Delegation not found' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(task));
    }

    const waitMatch = pathname.match(/^\/api\/intercom\/tasks\/([a-zA-Z0-9_-]+)\/wait$/);
    if (waitMatch && req.method === 'GET') {
      const taskId = waitMatch[1];
      const pollTimeout = parseInt(parsedUrl.query?.pollTimeout, 10) || 30000;

      let cleanedUp = false;
      let waiterRecord = null;

      // Clean up when client disconnects
      req.on('close', () => {
        if (!cleanedUp && waiterRecord) {
          cleanedUp = true;
          this.intercomService._removeWaiter(taskId, waiterRecord);
        }
      });

      try {
        const result = await this.intercomService.waitForCompletion(taskId, pollTimeout, (record) => {
          waiterRecord = record;
        });
        cleanedUp = true;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (e) {
        cleanedUp = true;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message }));
      }
    }

    if (pathname === '/api/intercom/claim' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const task = this.intercomService.claimTask(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(task));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/progress' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const result = this.intercomService.reportProgress(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message, code: e.code }));
      }
      return;
    }

    if (pathname === '/api/intercom/complete' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const task = this.intercomService.completeTask(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(task));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    if (pathname === '/api/intercom/fail' && req.method === 'POST') {
      try {
        const body = await this._readBody(req, res);
        const data = JSON.parse(body);
        const ok = this.intercomService.failTask(data);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: ok ? 'reported' : 'failed' }));
      } catch (e) {
        if (e.message === 'Payload Too Large') return;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }

    // 6. Shutdown endpoint
    if (pathname === '/api/shutdown' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'shutting_down' }));
      setTimeout(() => this.shutdown(), 200);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found' }));
  }

  _readBody(req, res, maxBytes = 1048576) {
    return new Promise((resolve, reject) => {
      const contentLength = parseInt(req.headers['content-length'], 10);
      if (!isNaN(contentLength) && contentLength > maxBytes) {
        let responded = false;
        req.on('data', () => {});
        req.on('end', () => {
          if (!responded) {
            responded = true;
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload Too Large: Content-Length exceeds 1MB limit' }));
          }
        });
        req.resume();
        return reject(new Error('Payload Too Large'));
      }

      let body = '';
      let receivedBytes = 0;
      let responded = false;

      req.on('data', (chunk) => {
        if (responded) return;
        receivedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
        if (receivedBytes > maxBytes) {
          responded = true;
          req.on('data', () => {});
          req.on('end', () => {
            res.writeHead(413, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload Too Large: Streamed body exceeds 1MB limit' }));
          });
          req.resume();
          return reject(new Error('Payload Too Large'));
        }
        body += chunk;
      });

      req.on('end', () => {
        if (!responded) resolve(body);
      });

      req.on('error', (err) => {
        if (!responded) {
          responded = true;
          reject(err);
        }
      });
    });
  }

  _serveStatic(req, res, pathname) {
    if (pathname.includes('\0') || pathname.includes('%00')) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Bad Request: Null Byte Detected');
    }

    let decodedPathname;
    try {
      decodedPathname = decodeURIComponent(pathname);
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Bad Request: Malformed URI');
    }

    if (decodedPathname.includes('\0')) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      return res.end('Bad Request: Null Byte Detected');
    }

    let filePath = decodedPathname === '/' ? '/index.html' : decodedPathname;
    const safeTarget = path.resolve(this.publicDir, '.' + filePath);

    // Relative containment check (handles Windows case-insensitivity)
    const rel = path.relative(this.publicDir, safeTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('Forbidden: Access Denied');
    }

    // Check whether realpath (resolving symlinks) escapes publicDir
    let realTarget;
    try {
      realTarget = fs.realpathSync(safeTarget);
      const realPublic = fs.realpathSync(this.publicDir);
      const realRel = path.relative(realPublic, realTarget);
      if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden: Symlink Escape Denied');
      }
    } catch (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('File Not Found');
    }

    fs.stat(realTarget, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('File Not Found');
      }

      const ext = path.extname(realTarget).toLowerCase();
      const mimeTypes = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.mjs': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.woff2': 'font/woff2'
      };

      const contentType = mimeTypes[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'X-Content-Type-Options': 'nosniff'
      });

      fs.createReadStream(realTarget).pipe(res);
    });
  }

  async shutdown() {
    console.log('[WorkbenchServer] Shutting down server and all child processes...');

    for (const ws of this.eventSockets) {
      try { ws.close(); } catch (e) {}
    }
    this.eventSockets.clear();

    if (this.dispatcher) this.dispatcher.stop();
    await this.terminalManager.shutdownAll();
    if (this.coordinatorService) {
      await this.coordinatorService.shutdown();
    }
    if (this.intercomService) {
      await this.intercomService.shutdown();
    }
    if (this.store) {
      // Let the last queued persistence settle, then close the database cleanly
      try { this.intercomService?._saveToStore(); } catch (e) {}
      this.store.close();
    }

    if (this.wssTerminals) this.wssTerminals.close();
    if (this.wssEvents) this.wssEvents.close();

    if (this.server) {
      await new Promise(r => this.server.close(r));
    }
    console.log('[WorkbenchServer] Shutdown complete.');
  }
}
