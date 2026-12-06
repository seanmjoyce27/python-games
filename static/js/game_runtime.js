/**
 * Python Game Builder — Game Runtime
 *
 * Runs a student's Python (via Pyodide) as a real game:
 *   - fixed 60 updates/second, no matter the monitor refresh rate
 *   - one set of input listeners for the whole page (no stacking on re-run)
 *   - every run gets a fresh Python namespace (no leftovers from old runs)
 *   - crisp high-DPI canvas sized from CANVAS_WIDTH / CANVAS_HEIGHT
 *   - "juice" helpers kids can call from Python: particles, screen shake,
 *     flashes, floating text, glow, sound effects, high scores, mouse input
 *
 * Everything the Python side can use is exposed on `window`, so templates
 * keep working with `from js import draw_rect, is_key_pressed, ...`.
 */
(function () {
    'use strict';

    const STEP_MS = 1000 / 60;
    const MAX_STEPS_PER_FRAME = 5;
    const DEFAULT_W = 600;
    const DEFAULT_H = 700;
    const GAME_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ']);

    // ------------------------------------------------------------------ audio
    class SoundBoard {
        constructor() {
            this.enabled = true;
            this.ctx = null;
            this.master = null;
            this.lastPlayed = {};
        }

        ensure() {
            if (this.ctx) return this.ctx;
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return null;
            this.ctx = new AC();
            this.master = this.ctx.createGain();
            this.master.gain.value = 0.35;
            this.master.connect(this.ctx.destination);
            return this.ctx;
        }

        tone(freq, duration = 0.12, type = 'square', volume = 0.4, slideTo = null, delay = 0) {
            const ctx = this.ensure();
            if (!ctx || !this.enabled) return;
            const t0 = ctx.currentTime + delay;
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = type;
            osc.frequency.setValueAtTime(freq, t0);
            if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + duration);
            gain.gain.setValueAtTime(0.0001, t0);
            gain.gain.exponentialRampToValueAtTime(volume, t0 + 0.01);
            gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
            osc.connect(gain);
            gain.connect(this.master);
            osc.start(t0);
            osc.stop(t0 + duration + 0.02);
        }

        noise(duration = 0.35, volume = 0.5, cutoff = 1200) {
            const ctx = this.ensure();
            if (!ctx || !this.enabled) return;
            const len = Math.floor(ctx.sampleRate * duration);
            const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
            const data = buffer.getChannelData(0);
            for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
            const src = ctx.createBufferSource();
            src.buffer = buffer;
            const filter = ctx.createBiquadFilter();
            filter.type = 'lowpass';
            filter.frequency.value = cutoff;
            const gain = ctx.createGain();
            gain.gain.value = volume;
            src.connect(filter);
            filter.connect(gain);
            gain.connect(this.master);
            src.start();
        }

        play(name) {
            if (!this.enabled) return;
            // Avoid ear-splitting stacks when a sound is triggered every frame.
            const now = performance.now();
            if (this.lastPlayed[name] && now - this.lastPlayed[name] < 40) return;
            this.lastPlayed[name] = now;

            switch (String(name)) {
                case 'eat':
                case 'coin':
                    this.tone(880, 0.07, 'square', 0.25);
                    this.tone(1320, 0.12, 'square', 0.25, null, 0.06);
                    break;
                case 'shoot':
                case 'laser':
                    this.tone(1100, 0.14, 'square', 0.18, 180);
                    break;
                case 'hit':
                case 'bounce':
                    this.tone(520, 0.06, 'triangle', 0.5);
                    break;
                case 'wall':
                    this.tone(260, 0.06, 'triangle', 0.5);
                    break;
                case 'explode':
                case 'boom':
                    this.noise(0.45, 0.7, 900);
                    this.tone(120, 0.3, 'sawtooth', 0.25, 40);
                    break;
                case 'hurt':
                    this.tone(300, 0.25, 'sawtooth', 0.3, 80);
                    break;
                case 'jump':
                    this.tone(320, 0.15, 'sine', 0.4, 720);
                    break;
                case 'powerup':
                    [523, 659, 784, 1047].forEach((f, i) => this.tone(f, 0.1, 'square', 0.2, null, i * 0.06));
                    break;
                case 'line':
                case 'clear':
                    [659, 784, 988, 1319].forEach((f, i) => this.tone(f, 0.12, 'triangle', 0.35, null, i * 0.05));
                    break;
                case 'win':
                    [523, 659, 784, 1047, 784, 1047].forEach((f, i) => this.tone(f, 0.16, 'square', 0.22, null, i * 0.1));
                    break;
                case 'lose':
                case 'gameover':
                    [392, 330, 262, 196].forEach((f, i) => this.tone(f, 0.22, 'sawtooth', 0.22, null, i * 0.16));
                    break;
                case 'start':
                    [392, 523, 659].forEach((f, i) => this.tone(f, 0.1, 'square', 0.22, null, i * 0.07));
                    break;
                case 'move':
                case 'tick':
                case 'click':
                    this.tone(660, 0.03, 'square', 0.12);
                    break;
                case 'rotate':
                    this.tone(740, 0.05, 'triangle', 0.3);
                    break;
                case 'drop':
                    this.tone(200, 0.1, 'triangle', 0.6, 90);
                    break;
                default:
                    this.tone(440, 0.08, 'square', 0.2);
            }
        }
    }

    // ---------------------------------------------------------------- runtime
    class GameRuntime {
        constructor(opts) {
            this.canvas = opts.canvas;
            this.stage = opts.stage;
            this.ctx = this.canvas.getContext('2d');
            this.gameName = opts.gameName || 'game';
            this.userId = opts.userId || 'anon';
            this.onConsole = opts.onConsole || (() => {});
            this.onRuntimeError = opts.onRuntimeError || (() => {});
            this.onStateChange = opts.onStateChange || (() => {});
            this.isEditorFocused = opts.isEditorFocused || (() => false);

            this.sound = new SoundBoard();
            this.pyodide = null;
            this.ns = null;
            this.updateFn = null;
            this.drawFn = null;
            this.code = '';

            this.state = 'idle'; // idle | running | paused | over | crashed
            this.rafId = null;
            this.lastTs = 0;
            this.acc = 0;
            this.fps = 0;
            this.fpsFrames = 0;
            this.fpsTime = 0;
            this.tick = 0;

            this.keys = {};
            this.justPressed = new Set();
            this.lastKey = '';
            this.mouse = { x: 0, y: 0, down: false, clicked: false };

            this.width = DEFAULT_W;
            this.height = DEFAULT_H;
            this.dpr = 1;

            this.particles = [];
            this.floaters = [];
            this.shakeAmount = 0;
            this.shakeX = 0;
            this.shakeY = 0;
            this.flashColor = '#ffffff';
            this.flashAlpha = 0;
            this.slowmo = 0;

            this.resize(DEFAULT_W, DEFAULT_H);
            this.installInput();
            this.installApi();
            this.drawIdleScreen();
        }

        // ----------------------------------------------------------- canvas
        resize(w, h) {
            this.width = Math.max(100, Math.round(w));
            this.height = Math.max(100, Math.round(h));
            this.dpr = Math.min(window.devicePixelRatio || 1, 2);
            this.canvas.width = this.width * this.dpr;
            this.canvas.height = this.height * this.dpr;
            this.canvas.style.aspectRatio = `${this.width} / ${this.height}`;
            this.resetTransform();
            this.stage.style.setProperty('--game-aspect', `${this.width} / ${this.height}`);
        }

        resetTransform() {
            this.ctx.setTransform(this.dpr, 0, 0, this.dpr, this.shakeX * this.dpr, this.shakeY * this.dpr);
        }

        drawIdleScreen() {
            const { ctx } = this;
            ctx.save();
            ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
            const g = ctx.createLinearGradient(0, 0, 0, this.height);
            g.addColorStop(0, '#141832');
            g.addColorStop(1, '#0b0d1c');
            ctx.fillStyle = g;
            ctx.fillRect(0, 0, this.width, this.height);
            ctx.strokeStyle = 'rgba(124, 140, 255, 0.08)';
            ctx.lineWidth = 1;
            for (let x = 0; x <= this.width; x += 40) {
                ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, this.height); ctx.stroke();
            }
            for (let y = 0; y <= this.height; y += 40) {
                ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(this.width, y + 0.5); ctx.stroke();
            }
            ctx.restore();
        }

        // ------------------------------------------------------------ input
        installInput() {
            const keyName = (e) => e.key;
            const variants = (k) => (k.length === 1 ? [k, k.toLowerCase(), k.toUpperCase()] : [k]);

            window.addEventListener('keydown', (e) => {
                if (this.isEditorFocused() || this.isTypingInField(e.target)) return;
                if (this.state === 'idle') return;

                if (e.key === 'Escape' && (this.state === 'running' || this.state === 'paused')) {
                    this.togglePause();
                    e.preventDefault();
                    return;
                }
                if (e.key === 'Enter' && (this.state === 'over' || this.state === 'crashed')) {
                    this.restart();
                    e.preventDefault();
                    return;
                }

                const k = keyName(e);
                if (!e.repeat) variants(k).forEach((v) => this.justPressed.add(v));
                variants(k).forEach((v) => { this.keys[v] = true; });
                this.lastKey = k;
                if (GAME_KEYS.has(k)) e.preventDefault();
            });

            window.addEventListener('keyup', (e) => {
                variants(keyName(e)).forEach((v) => { this.keys[v] = false; });
            });

            // Losing focus (alt-tab, clicking the editor) should release keys.
            window.addEventListener('blur', () => { this.keys = {}; });

            const toGame = (e) => {
                const rect = this.canvas.getBoundingClientRect();
                return {
                    x: ((e.clientX - rect.left) / rect.width) * this.width,
                    y: ((e.clientY - rect.top) / rect.height) * this.height,
                };
            };
            this.canvas.addEventListener('mousemove', (e) => Object.assign(this.mouse, toGame(e)));
            this.canvas.addEventListener('mousedown', (e) => {
                Object.assign(this.mouse, toGame(e));
                this.mouse.down = true;
                this.mouse.clicked = true;
                this.mouse.button = e.button;
            });
            window.addEventListener('mouseup', () => { this.mouse.down = false; });
            this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
        }

        isTypingInField(el) {
            if (!el) return false;
            const tag = (el.tagName || '').toLowerCase();
            return tag === 'input' || tag === 'textarea' || el.isContentEditable;
        }

        // ----------------------------------------------------- python API
        installApi() {
            const rt = this;
            const ctx = this.ctx;
            const num = (v, d = 0) => (v === undefined || v === null || Number.isNaN(Number(v)) ? d : Number(v));

            const api = {
                // --- classic API (unchanged signatures) ---
                clear_screen() {
                    ctx.save();
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.fillStyle = '#000';
                    ctx.fillRect(0, 0, rt.canvas.width, rt.canvas.height);
                    ctx.restore();
                },
                draw_rect(x, y, w, h, color) {
                    ctx.fillStyle = color || '#fff';
                    ctx.fillRect(num(x), num(y), num(w), num(h));
                },
                draw_circle(x, y, r, color) {
                    ctx.beginPath();
                    ctx.arc(num(x), num(y), Math.max(0, num(r)), 0, Math.PI * 2);
                    ctx.fillStyle = color || '#fff';
                    ctx.fill();
                },
                draw_text(text, x, y, color, font, align) {
                    ctx.fillStyle = color || '#fff';
                    ctx.font = font || '20px Arial';
                    ctx.textAlign = align || 'left';
                    ctx.textBaseline = 'alphabetic';
                    ctx.fillText(String(text), num(x), num(y));
                    ctx.textAlign = 'left';
                },
                is_key_pressed(key) { return rt.keys[key] === true; },
                get_last_key() { return rt.lastKey; },

                // --- new shapes ---
                draw_text_center(text, x, y, color, font) { api.draw_text(text, x, y, color, font, 'center'); },
                draw_line(x1, y1, x2, y2, color, width) {
                    ctx.strokeStyle = color || '#fff';
                    ctx.lineWidth = num(width, 2);
                    ctx.lineCap = 'round';
                    ctx.beginPath();
                    ctx.moveTo(num(x1), num(y1));
                    ctx.lineTo(num(x2), num(y2));
                    ctx.stroke();
                },
                draw_rect_outline(x, y, w, h, color, width) {
                    ctx.strokeStyle = color || '#fff';
                    ctx.lineWidth = num(width, 2);
                    ctx.strokeRect(num(x), num(y), num(w), num(h));
                },
                draw_round_rect(x, y, w, h, radius, color) {
                    ctx.fillStyle = color || '#fff';
                    ctx.beginPath();
                    if (ctx.roundRect) ctx.roundRect(num(x), num(y), num(w), num(h), num(radius, 6));
                    else ctx.rect(num(x), num(y), num(w), num(h));
                    ctx.fill();
                },
                draw_gradient_rect(x, y, w, h, top, bottom) {
                    const g = ctx.createLinearGradient(0, num(y), 0, num(y) + num(h));
                    g.addColorStop(0, top || '#000');
                    g.addColorStop(1, bottom || '#000');
                    ctx.fillStyle = g;
                    ctx.fillRect(num(x), num(y), num(w), num(h));
                },
                draw_ring(x, y, r, color, width) {
                    ctx.strokeStyle = color || '#fff';
                    ctx.lineWidth = num(width, 2);
                    ctx.beginPath();
                    ctx.arc(num(x), num(y), Math.max(0, num(r)), 0, Math.PI * 2);
                    ctx.stroke();
                },
                draw_star(x, y, r, color, points) {
                    const p = num(points, 5);
                    ctx.fillStyle = color || '#ffd700';
                    ctx.beginPath();
                    for (let i = 0; i < p * 2; i++) {
                        const rad = i % 2 === 0 ? num(r) : num(r) * 0.45;
                        const a = (Math.PI * i) / p - Math.PI / 2;
                        const px = num(x) + Math.cos(a) * rad;
                        const py = num(y) + Math.sin(a) * rad;
                        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
                    }
                    ctx.closePath();
                    ctx.fill();
                },

                // --- style ---
                set_glow(color, blur) {
                    ctx.shadowColor = color || '#fff';
                    ctx.shadowBlur = num(blur, 15);
                },
                clear_glow() { ctx.shadowBlur = 0; ctx.shadowColor = 'transparent'; },
                set_alpha(a) { ctx.globalAlpha = Math.max(0, Math.min(1, num(a, 1))); },

                // --- juice ---
                spawn_particles(x, y, color, count, speed, size) {
                    const n = Math.min(200, num(count, 14));
                    const s = num(speed, 4);
                    for (let i = 0; i < n; i++) {
                        const a = Math.random() * Math.PI * 2;
                        const v = s * (0.35 + Math.random() * 0.9);
                        const life = 25 + Math.random() * 25;
                        rt.particles.push({
                            x: num(x), y: num(y),
                            vx: Math.cos(a) * v, vy: Math.sin(a) * v,
                            life, max: life,
                            size: num(size, 3) * (0.6 + Math.random() * 0.8),
                            color: color || '#ffffff',
                        });
                    }
                    if (rt.particles.length > 1500) rt.particles.splice(0, rt.particles.length - 1500);
                },
                float_text(text, x, y, color, size) {
                    rt.floaters.push({ text: String(text), x: num(x), y: num(y), color: color || '#fff', size: num(size, 22), life: 50, max: 50 });
                },
                shake(amount) { rt.shakeAmount = Math.max(rt.shakeAmount, num(amount, 8)); },
                flash(color, strength) { rt.flashColor = color || '#ffffff'; rt.flashAlpha = Math.min(1, num(strength, 0.5)); },
                slow_motion(frames) { rt.slowmo = Math.max(rt.slowmo, num(frames, 20)); },

                // --- sound ---
                play_sound(name) { rt.sound.play(name); },
                play_tone(freq, seconds, wave) { rt.sound.tone(num(freq, 440), num(seconds, 0.15), wave || 'square', 0.3); },

                // --- input extras ---
                was_key_pressed(key) { return rt.justPressed.has(key); },
                get_mouse_x() { return rt.mouse.x; },
                get_mouse_y() { return rt.mouse.y; },
                is_mouse_down() { return rt.mouse.down; },
                was_mouse_clicked() { return rt.mouse.clicked; },

                // --- progress ---
                get_high_score() {
                    try { return Number(localStorage.getItem(rt.hsKey()) || 0); } catch (e) { return 0; }
                },
                save_high_score(score) {
                    const best = api.get_high_score();
                    const s = num(score);
                    if (s > best) {
                        try { localStorage.setItem(rt.hsKey(), String(s)); } catch (e) { /* storage blocked */ }
                        return s;
                    }
                    return best;
                },
                get_frame() { return rt.tick; },
                get_width() { return rt.width; },
                get_height() { return rt.height; },
            };

            this.api = api;
            Object.assign(window, api);
        }

        hsKey() { return `highscore:${this.gameName}:${this.userId}`; }

        // ----------------------------------------------------------- run
        setPyodide(pyodide) { this.pyodide = pyodide; }

        /**
         * Execute student code in a fresh namespace and start the loop if the
         * code defines update() and/or draw(). Returns {ok, hasLoop, error}.
         */
        run(code) {
            this.stop(true);
            this.code = code;
            this.resetEffects();
            this.keys = {};
            this.justPressed.clear();
            this.tick = 0;

            const py = this.pyodide;
            const ns = py.globals.get('dict')();
            ns.set('__name__', '__main__');
            this.ns = ns;

            try {
                py.runPython(code, { globals: ns, filename: '<exec>' });
            } catch (err) {
                this.setState('crashed');
                return { ok: false, hasLoop: false, error: err };
            }

            const w = this.readNumber('CANVAS_WIDTH', DEFAULT_W);
            const h = this.readNumber('CANVAS_HEIGHT', DEFAULT_H);
            if (w !== this.width || h !== this.height || this.dpr !== Math.min(window.devicePixelRatio || 1, 2)) {
                this.resize(w, h);
            }

            this.updateFn = this.getCallable('update');
            this.drawFn = this.getCallable('draw');
            const hasLoop = !!(this.updateFn || this.drawFn);

            if (hasLoop) {
                this.sound.ensure();
                this.setState('running');
                this.lastTs = performance.now();
                this.acc = 0;
                this.fpsTime = this.lastTs;
                this.fpsFrames = 0;
                this.rafId = requestAnimationFrame(this.frame);
            } else {
                this.setState('idle');
            }
            return { ok: true, hasLoop };
        }

        restart() {
            if (this.code) this.onRestart ? this.onRestart() : this.run(this.code);
        }

        readNumber(name, fallback) {
            try {
                const v = this.ns.get(name);
                return typeof v === 'number' && v > 50 && v < 4000 ? v : fallback;
            } catch (e) { return fallback; }
        }

        getCallable(name) {
            const v = this.ns.get(name);
            if (v && typeof v === 'function') return v;
            if (v && v.destroy) v.destroy();
            return null;
        }

        isGameOver() {
            if (!this.ns) return false;
            for (const flag of ['game_over', 'game_won', 'won']) {
                const v = this.ns.get(flag);
                if (v === true) return true;
            }
            return false;
        }

        frame = (ts) => {
            if (this.state !== 'running' && this.state !== 'over') return;
            let dt = ts - this.lastTs;
            this.lastTs = ts;
            if (dt > 250) dt = STEP_MS; // tab was hidden; don't fast-forward
            this.acc += dt;

            let steps = 0;
            try {
                while (this.acc >= STEP_MS && steps < MAX_STEPS_PER_FRAME) {
                    this.acc -= STEP_MS;
                    steps++;
                    if (this.slowmo > 0) {
                        this.slowmo--;
                        if (this.slowmo % 2 === 1) { this.stepEffects(); continue; }
                    }
                    if (this.updateFn) this.updateFn();
                    this.justPressed.clear();
                    this.mouse.clicked = false;
                    this.stepEffects();
                    this.tick++;
                }
                if (steps === MAX_STEPS_PER_FRAME) this.acc = 0;
                this.render();
            } catch (err) {
                this.crash(err);
                return;
            }

            // FPS meter
            this.fpsFrames++;
            if (ts - this.fpsTime >= 500) {
                this.fps = Math.round((this.fpsFrames * 1000) / (ts - this.fpsTime));
                this.fpsFrames = 0;
                this.fpsTime = ts;
                this.onStateChange(this.state, { fps: this.fps });
            }

            const over = this.isGameOver();
            if (over && this.state === 'running') this.setState('over');
            else if (!over && this.state === 'over') this.setState('running');

            this.rafId = requestAnimationFrame(this.frame);
        };

        render() {
            const { ctx } = this;
            ctx.save();
            this.resetTransform();
            ctx.globalAlpha = 1;
            ctx.shadowBlur = 0;
            if (this.drawFn) this.drawFn();
            ctx.restore();

            ctx.save();
            this.resetTransform();
            this.drawEffects();
            ctx.restore();
        }

        stepEffects() {
            for (const p of this.particles) {
                p.x += p.vx;
                p.y += p.vy;
                p.vx *= 0.96;
                p.vy = p.vy * 0.96 + 0.08;
                p.life--;
            }
            this.particles = this.particles.filter((p) => p.life > 0);

            for (const f of this.floaters) { f.y -= 1.1; f.life--; }
            this.floaters = this.floaters.filter((f) => f.life > 0);

            if (this.shakeAmount > 0.3) {
                this.shakeX = (Math.random() * 2 - 1) * this.shakeAmount;
                this.shakeY = (Math.random() * 2 - 1) * this.shakeAmount;
                this.shakeAmount *= 0.86;
            } else {
                this.shakeAmount = 0;
                this.shakeX = 0;
                this.shakeY = 0;
            }
            this.flashAlpha *= 0.85;
            if (this.flashAlpha < 0.01) this.flashAlpha = 0;
        }

        drawEffects() {
            const { ctx } = this;
            if (this.particles.length) {
                ctx.globalCompositeOperation = 'lighter';
                for (const p of this.particles) {
                    ctx.globalAlpha = Math.max(0, p.life / p.max);
                    ctx.fillStyle = p.color;
                    ctx.beginPath();
                    ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
                    ctx.fill();
                }
                ctx.globalCompositeOperation = 'source-over';
            }
            for (const f of this.floaters) {
                const t = f.life / f.max;
                ctx.globalAlpha = Math.min(1, t * 1.6);
                ctx.font = `800 ${f.size}px Fredoka, "Trebuchet MS", sans-serif`;
                ctx.textAlign = 'center';
                ctx.lineWidth = 4;
                ctx.strokeStyle = 'rgba(0,0,0,0.6)';
                ctx.strokeText(f.text, f.x, f.y);
                ctx.fillStyle = f.color;
                ctx.fillText(f.text, f.x, f.y);
            }
            ctx.textAlign = 'left';
            if (this.flashAlpha > 0) {
                ctx.globalAlpha = this.flashAlpha;
                ctx.fillStyle = this.flashColor;
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
            }
            ctx.globalAlpha = 1;
        }

        resetEffects() {
            this.particles = [];
            this.floaters = [];
            this.shakeAmount = 0;
            this.shakeX = 0;
            this.shakeY = 0;
            this.flashAlpha = 0;
            this.slowmo = 0;
        }

        crash(err) {
            if (this.rafId) cancelAnimationFrame(this.rafId);
            this.rafId = null;
            this.setState('crashed');
            this.onRuntimeError(err);
        }

        togglePause() {
            if (this.state === 'running') {
                cancelAnimationFrame(this.rafId);
                this.rafId = null;
                this.keys = {};
                this.setState('paused');
            } else if (this.state === 'paused') {
                this.setState('running');
                this.lastTs = performance.now();
                this.rafId = requestAnimationFrame(this.frame);
            }
        }

        stop(silent = false) {
            if (this.rafId) cancelAnimationFrame(this.rafId);
            this.rafId = null;
            for (const fn of ['updateFn', 'drawFn']) {
                if (this[fn] && this[fn].destroy) {
                    try { this[fn].destroy(); } catch (e) { /* already gone */ }
                }
                this[fn] = null;
            }
            if (this.ns) {
                try { this.ns.destroy(); } catch (e) { /* already gone */ }
                this.ns = null;
            }
            this.resetEffects();
            this.resetTransform();
            if (!silent) {
                this.drawIdleScreen();
                this.setState('idle');
            }
        }

        setState(state) {
            this.state = state;
            this.stage.dataset.state = state;
            this.onStateChange(state, { fps: this.fps });
        }
    }

    // ------------------------------------------------------ error helpers
    const FRIENDLY_ERRORS = {
        SyntaxError: ['Python got confused reading this line', 'Look for a missing colon :, quote, bracket, or a typo.'],
        IndentationError: ['The spacing is off', 'Lines inside if, for, def, and class need 4 spaces in front. Make lines in the same block line up.'],
        TabError: ['Tabs and spaces got mixed', 'Use only spaces (4 per level) to indent.'],
        NameError: ['Python doesn\'t know that name', 'Check the spelling and capital letters. Did you create the variable before using it?'],
        TypeError: ['Mixing things that don\'t fit', 'Maybe you added a number to text, or called a function with the wrong number of values.'],
        AttributeError: ['That object doesn\'t have that part', 'Check the spelling after the dot, like player.speed.'],
        IndexError: ['Reached past the end of a list', 'A list with 3 items only has spots 0, 1 and 2.'],
        KeyError: ['That key isn\'t in the dictionary', 'Check the key spelling, or add it to the dictionary first.'],
        ZeroDivisionError: ['Divided by zero', 'Nothing can be divided by 0. Make sure the number on the bottom isn\'t 0.'],
        ValueError: ['That value doesn\'t work here', 'The type is right but the value isn\'t — like int("hello").'],
        RecursionError: ['A function kept calling itself forever', 'Make sure your function has a way to stop.'],
        ImportError: ['Couldn\'t import that', 'Check the name after import. Only some modules work in the browser.'],
        ModuleNotFoundError: ['That module doesn\'t exist here', 'Check the spelling of the module name.'],
    };

    function explainPythonError(err) {
        const raw = String((err && err.message) || err || 'Unknown error');
        const lines = raw.trim().split('\n');
        const last = lines[lines.length - 1] || raw;
        const typeMatch = last.match(/^(\w+(?:Error|Exception|Warning)?)\s*:?\s*(.*)$/);
        const type = typeMatch ? typeMatch[1] : 'Error';
        const detail = typeMatch ? typeMatch[2] : last;

        let line = null;
        const re = /File "<exec>", line (\d+)/g;
        let m;
        while ((m = re.exec(raw)) !== null) line = parseInt(m[1], 10);
        if (line === null) {
            const alt = raw.match(/line (\d+)/);
            if (alt) line = parseInt(alt[1], 10);
        }
        const inFn = (raw.match(/File "<exec>", line \d+, in (\w+)/g) || []).pop();
        const fn = inFn ? inFn.replace(/.*in /, '') : null;

        const [title, tip] = FRIENDLY_ERRORS[type] || ['Something went wrong', 'Read the message below, fix one thing, and run again.'];
        return { type, detail, line, fn, title, tip, raw };
    }

    window.GameRuntime = GameRuntime;
    window.explainPythonError = explainPythonError;
})();
