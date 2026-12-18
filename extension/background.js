chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === "SEND_TO_PYTHON") {
        fetch('http://127.0.0.1:8000/predict', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(message.payload)
        })
        .then(response => {
            if (!response.ok) throw new Error(`HTTP Error: ${response.status}`);
            return response.json();
        })
        .then(data => sendResponse({ success: true, data: data }))
        .catch(error => {
            console.error("Error:", error);
            sendResponse({ success: false, error: error.message });
        });
        return true;
    }

    if (message.action === "MOD_DECISION") {
        fetch('http://127.0.0.1:8000/feedback', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(message.payload)
        })
        .then(response => response.json())
        .then(data => sendResponse({ success: true, data: data }))
        .catch(error => {
            console.error("Feedback error:", error);
            sendResponse({ success: false, error: error.message });
        });
        return true;
    }

    if (message.action === "CHECK_VERSION") {
        fetch('http://127.0.0.1:8000/version')
        .then(response => response.json())
        .then(data => sendResponse({ success: true, version: data.version }))
        .catch(error => sendResponse({ success: false }));
        return true;
    }
});