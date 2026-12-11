import '../tokens.css';
import '../components.css';
import '../app.css';
import '../video.css';
import { mountShell } from '../lib/shell.js';
import { mountVideoPage } from '../lib/video-page.js';

mountShell();
mountVideoPage('demo');
