# Reddit ModQueue Trust Score

## About
This repository contains the source code of an academic proof-of-concept developed for a university thesis. The goal is to support Reddit moderators by displaying a Trust Score (removal risk percentage) next to each post in the Mod Queue, computed by a local ML model.

The system is a **decision-support tool**: it never approves or removes posts on its own, the moderator always makes the final call.

## Repository Structure
```
├── extension/    -- Chrome extension
├── server/       -- Local FastAPI server
└── ml_pipeline/  -- Jupyter notebook (EDA, training, evaluation)
```

## Architecture
The project has three components:

1. **ML model**: a binary classifier trained offline on a historical moderation dataset, exported as `model.pkl` and loaded by the server.

2. **Local server**: a FastAPI server that loads the model and exposes a `/predict` endpoint. It receives post data from the extension and returns a risk score.

3. **Chrome extension**: a content script that activates only on `/mod/queue` pages. When the queue loads, it reads all visible posts and sends them asynchronously to the local server. Results are cached using content hashing (one hash for the post list, one for the side panel). For each post it displays:
   - a colored stripe on the left side of each row in the queue list
   - a risk badge (e.g. `Risk: 67%`) inside the post when opened in the side panel

The popup includes a sensitivity slider that sets the threshold above which a badge turns red. For example, with the slider at 60%, a post scored 55% is shown in green; moving the slider to 40% turns the same post red.

> **Note:** the slider only changes badge colors, not the risk score.

> **Note:** The focus of the project for the university thesis is the ML pipeline and the server.

## ML Pipeline
The dataset contains historical moderation data from a single subreddit and is heavily imbalanced (~81% approved, ~19% removed).

Model selection and evaluation use **nested 5-fold cross-validation** with `StratifiedKFold`. An `imblearn` pipeline combines TF-IDF vectorization, class imbalance handling (`RandomUnderSampler` or class weights) and three classifiers (XGBoost, Random Forest, Logistic Regression), compared in a single `GridSearchCV`. SMOTE was tested during development and then excluded.

**Estimated performance (nested CV):**
- Macro F1-score: `0.6568 (+/- 0.0033)`

**Selected model:** Random Forest with class weights.

### Features (11 total: TF-IDF text + 10 numerical)
- `text_length`: character count of the post body
- `word_count`: word count of the post body
- `avg_word_length`: average word length
- `link_count`: number of URLs in the text
- `caps_ratio`: ratio of all-caps words to total length
- `repeated_punct`: sequences of repeated `!` or `?`
- `hour_of_day`: UTC hour of submission
- `username_num_count`: digits in the author's username
- `username_length`: length of the author's username
- `username_underscore`: underscores in the author's username

The username features exist because many bot accounts share the same naming pattern. They are used as a signal for the moderator and not as an automated decision.

> Upvotes and downvotes were intentionally excluded due to temporal leakage: those signals are not available at moderation time.

### Fine-Tuning
The system uses the moderator's feedback to update the model. When the moderator approves or removes a post, a `MOD_DECISION` payload is sent to the server, which stores the post data in two SQLite tables: `posts` and `mod_actions`.

Every time `MIN_DECISIONS` new decisions have been collected (25 by default, configurable in the `.env` file), the Random Forest is updated in the background. The newly trained model is saved as a timestamped checkpoint in `server/checkpoints/`; a background thread detects the file and reloads the weights without restarting the server.

> [!IMPORTANT]
> Reddit opens mod queue posts in a side panel (keeping the `/mod/queue` URL) only when the browser window is wide enough. If the window is too narrow, Reddit navigates to the full post page (`/comments/...`) and the extension does not display the risk badge. Make sure the browser window is **fully maximized** when using the extension.

## Current Status
- [x] EDA
- [x] Feature engineering and model comparison
- [x] Nested CV evaluation and model export
- [x] FastAPI server
- [x] Chrome extension
- [x] Content hashing and caching
- [x] SQLite database and fine-tuning

## Privacy
The training data contains Reddit usernames and post texts, so **no dataset, database or checkpoint is included in this repository**. The notebook is shared with cleared outputs for the same reason.

## Setup

### Model
The trained model (`model.pkl`) is not included in this repository because of GitHub's file size limits and because it embeds a vocabulary derived from post texts.

> **Known limitation:** the published `model.pkl` was produced by an earlier version of the notebook, so running the notebook does not regenerate exactly the same file.

### Configure the environment
```bash
cp .env.example .env
# edit .env if needed
```

### Start the local server
Create and activate a virtual environment, install the dependencies, then start the server:

```bash
cd server

# create the virtual environment (first time only)
python -m venv .venv

# activate it
# on Windows:
.venv\Scripts\activate
# on macOS/Linux:
source .venv/bin/activate

# install dependencies (first time only)
pip install -r requirements.txt

# start the server
python -m uvicorn main:app --reload --host 127.0.0.1 --port 8000
```

### Load the extension in Chrome
1. Open `chrome://extensions`
2. Enable *Developer mode*
3. Click *Load unpacked* and select the `extension/` folder

The extension activates automatically when you navigate to `reddit.com/mod/queue`.