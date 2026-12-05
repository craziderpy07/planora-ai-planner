(() => {
    const sky = document.getElementById('night-sky');
    const toggle = document.getElementById('night-animation');
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let enabled = true;
    try {
        enabled = localStorage.getItem('planora-night-animation') !== 'off';
    }
    catch {
    }

    // Create decorative stars together before adding them to the page.
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < 110; i++) {
        const star = document.createElement('span');
        star.className = i % 9 === 0 ? 'night-star cross' : 'night-star';
        star.style.left = `${Math.random() * 100}%`;
        star.style.top = `${Math.random() * 100}%`;
        star.style.setProperty('--size', `${i % 9 === 0 ? 10 : 2 + i % 3}px`);
        star.style.setProperty('--period', `${5 + i % 7}s`);
        star.style.setProperty('--delay', `${-Math.random() * 12}s`);
        fragment.appendChild(star);
    }

    sky.appendChild(fragment);
    function applyPreference() {
        document.documentElement.classList.toggle('stars-paused', !enabled || motion.matches);
        toggle.checked = enabled;
    }

    toggle.addEventListener('change', () => {
        enabled = toggle.checked;
        try {
            localStorage.setItem('planora-night-animation', enabled ? 'on' : 'off');
        }
        catch {
        }
        applyPreference();
    });
    
    motion.addEventListener('change', applyPreference);
    applyPreference();
})();
