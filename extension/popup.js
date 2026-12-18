const slider = document.getElementById('threshold-slider');
const valueLabel = document.getElementById('threshold-value');

chrome.storage.local.get('threshold', (result) => {
    const saved = result.threshold !== undefined ? result.threshold : 40;
    slider.value = saved;
    valueLabel.textContent = saved + '%';
});

slider.addEventListener('input', () => {
    const value = parseInt(slider.value);
    valueLabel.textContent = value + '%';
    chrome.storage.local.set({ threshold: value });
});