# Reddit ModQueue Trust Score

-----

## About
This repository contains the source code for an academic proof-of-concept 
developed for a University thesis. The goal is to assist Reddit moderators 
by displaying a real-time Trust Score (removal risk percentage) next to each 
post opened from the Mod Queue, using a local ML model.

## Repository Structure
```
├── extension/ -- Chrome Extension
├── server/ -- Local FastAPI server + exported model
└── ml_pipeline/ -- Jupyter notebook (EDA, training, evaluation)
```

## Architecture
The project is divided into 3 components:

1. **ML Model**: A binary classifier trained offline on a historical 
   moderation dataset. Exported as `model.pkl` and loaded by the server.

2. **Local Server**: A FastAPI server that loads the frozen model and 
   exposes a `/predict` endpoint. Receives post data from the extension 
   and returns a risk score.

3. **Chrome Extension**: A content script that activates only on `/mod/queue` 
   pages. When the mod queue loads, it automatically reads all visible posts 
   and sends them to the local server asynchronously. Caching is used. For each post it displays:
   - A colored stripe on the left side of each row in the queue list
   - A Risk badge (e.g. Risk: 67%) inside the post when opened in the panel

Also includes a sensitivity slider in the popup to adjust the risk threshold: 
the minimum score above which a badge turns yellow. For example, with 
the slider at 60%, a post scored 55% shows green; move it to 40% and 
the same post turns yellow. The red threshold is fixed at 70% regardless 
of the slider.

> **Note:** The slider only changes badge colors, not the risk score %.

## ML Pipeline
The dataset consists of historical moderation data from a single subreddit, 
heavily imbalanced (~81% approved, ~19% removed).

Model evaluation and selection used **Nested 5-Fold Cross Validation** 
with `StratifiedKFold`. An `imblearn` pipeline integrates TF-IDF 
vectorization, class imbalance handling (SMOTE, RandomUnderSampler, 
Class Weights), and three classifiers (XGBoost, Random Forest, Logistic 
Regression) compared in a single GridSearchCV.

**Estimated Performance:**
- **Macro F1-Score:** `0.6568 (+/- 0.0033)`

**Selected Model:** Random Forest + Class Weights

### Features (11 total: TF-IDF text + 10 numerical)
- `text_length`: character count of post body
- `word_count`: word count of post body
- `avg_word_length`: average word length
- `link_count`: number of URLs in text
- `caps_ratio`: ratio of all-caps words to total length
- `repeated_punct`: sequences of repeated `!` or `?`
- `hour_of_day`: UTC hour of post submission
- `username_num_count`: digits in the author's username
- `username_length`: length of the author's username
- `username_underscore`: underscores in the author's username

> Upvotes and downvotes were intentionally excluded due to temporal 
> leakage. those signals are not available at moderation time.

### Fine-Tuning
The system uses feedback collected during moderation to retrain and update the model. 
When the moderator approves or removes a post, a `MOD_DECISION` payload is triggered, 
saving all the post's data in 2 tables: `posts` and `mod_actions`.

Retraining runs in the background when `MIN_DECISIONS` (configurable in the `.env` file) is reached.
The new trained model is saved as a timestamped checkpoint in `/server/checkpoints/`. 
The server's background thread detects the file and reloads the weights dynamically.

> [!IMPORTANT]
> Reddit opens mod queue posts in a side panel (keeping the `/mod/queue` URL) 
> only when the browser window is wide enough. If the window is too narrow, Reddit 
> navigates to the full post page (`/comments/...`) instead, and the extension 
> will not display the risk badge. Make sure the browser window is **fully maximized** when using the extension

## Current Status
- [x] EDA
- [x] Feature engineering and model comparison
- [x] Nested CV evaluation and model export
- [x] FastAPI server
- [x] Chrome Extension
- [x] Content hashing & Caching
- [x] SQLite DB & Fine-tuning

-----

## Setup

### Model Download
Due to GitHub's file size limitations, the trained model (`model.pkl`) is not included in this repository. 

1. Download the model [here](https://drive.google.com/file/d/13eNqFR_lCwhNn7XJ96nvQnxkDcrB1_U7/view?usp=drive_link)
2. Place the downloaded `model.pkl` file inside the `server/` directory.

*(Note for developers: At the moment, it's not possible to generate the current model.pkl (the one linked above) if you choose to run the Jupyter Notebook).*

### Configure the environment
```bash
cp .env.example .env
# edit .env if needed
```

### Start the local server
Create and activate a virtual environment, install dependencies, then start the server:

```bash
cd server

# create virtual environment (first time only)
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
2. Enable _Developer mode_
3. Click _Load unpacked_ and select the `extension/` folder

The extension will activate automatically when you navigate to `reddit.com/mod/queue`.