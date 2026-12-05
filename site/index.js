// --- BACKGROUND ANIMATION (Procedural Particles) ---
const canvas = document.getElementById('bgCanvas');
const ctx = canvas.getContext('2d');
let particles = [];
let width, height;

function initCanvas() {
    width = canvas.width = window.innerWidth;
    height = canvas.height = window.innerHeight;
    particles = [];
    const count = Math.min(width / 15, 80); // Responsive count
    for (let i = 0; i < count; i++) {
        particles.push({
            x: Math.random() * width,
            y: Math.random() * height,
            vx: (Math.random() - 0.5) * 0.3,
            vy: (Math.random() - 0.5) * 0.3,
            size: Math.random() * 1.5 + 0.5
        });
    }
}

function animateBackground() {
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = 'rgba(0, 210, 255, 0.4)';
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';

    particles.forEach((p, i) => {
        p.x += p.vx;
        p.y += p.vy;

        if (p.x < 0 || p.x > width) p.vx *= -1;
        if (p.y < 0 || p.y > height) p.vy *= -1;

        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();

        // Connect particles
        for (let j = i + 1; j < particles.length; j++) {
            const p2 = particles[j];
            const dist = Math.hypot(p.x - p2.x, p.y - p2.y);
            if (dist < 180) {
                ctx.lineWidth = 1 - dist / 180;
                ctx.beginPath();
                ctx.moveTo(p.x, p.y);
                ctx.lineTo(p2.x, p2.y);
                ctx.stroke();
            }
        }
    });
    requestAnimationFrame(animateBackground);
}

window.addEventListener('resize', initCanvas);
initCanvas();
animateBackground();


// --- MOUSE EFFECTS ---
const cursor = document.querySelector('.cursor-glow');
const heroMedia = document.querySelector('.hero-media');

document.addEventListener('mousemove', (e) => {
    // Cursor glow follow
    if (cursor) {
        cursor.style.left = e.clientX + 'px';
        cursor.style.top = e.clientY + 'px';
    }

    // Hero media subtle parallax
    if (heroMedia) {
        const xVal = (e.clientX - window.innerWidth / 2) / 60;
        const yVal = (e.clientY - window.innerHeight / 2) / 60;
        heroMedia.style.transform = `translate(${xVal}px, ${yVal}px)`;
    }
});


// --- SCROLL REVEAL OBSERVER ---
const revealObserver = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
        if (entry.isIntersecting) {
            entry.target.classList.add('active');
        }
    });
}, { threshold: 0.15 });

document.querySelectorAll('.reveal').forEach(el => revealObserver.observe(el));


// --- NAVIGATION BLUR HANDLER ---
window.addEventListener('scroll', () => {
    const nav = document.querySelector('nav');
    if (window.scrollY > 50) {
        nav.style.background = 'rgba(5, 5, 5, 0.9)';
        nav.style.padding = '15px 8%';
    } else {
        nav.style.background = 'linear-gradient(to bottom, rgba(5,5,5,0.8), transparent)';
        nav.style.padding = '25px 8%';
    }
});
