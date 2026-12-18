import sys
import os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import pandas as pd
import joblib
import re
import sqlite3
from datetime import datetime
from fastapi import FastAPI, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from typing import Optional
from dotenv import load_dotenv
from finetuning import run_finetune, MIN_DECISIONS
import threading
import time

load_dotenv()

_SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(_SERVER_DIR, "modqueue.db")
MODEL_PATH = os.path.join(_SERVER_DIR, "model.pkl")
CHECKPOINT_DIR = os.path.join(_SERVER_DIR, "checkpoints")
WATCHER_INTERVAL = int(os.getenv("WATCHER_INTERVAL_SECONDS", "30"))
HOST = os.getenv("HOST", "127.0.0.1")
PORT = int(os.getenv("PORT", "8000"))

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn

def init_db():
    conn = get_db()
    conn.execute("""
        CREATE TABLE IF NOT EXISTS posts (
            fullname        TEXT PRIMARY KEY,
            title           TEXT,
            author          TEXT,
            body            TEXT,
            timestamp_post  TEXT,
            spam_score      REAL,
            captured_at     TEXT
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS mod_actions (
            id                  INTEGER PRIMARY KEY AUTOINCREMENT,
            fullname            TEXT NOT NULL,
            mod_id              TEXT,
            decision            TEXT,
            timestamp_modaction TEXT,
            FOREIGN KEY (fullname) REFERENCES posts(fullname)
        )
    """)
    conn.commit()
    conn.close()

init_db()

try:
    model = joblib.load(MODEL_PATH)
    print("Model loaded.")
except Exception as e:
    print(f"Error loading model: {e}")
    model = None

class PostData(BaseModel):
    title: str
    author: str
    body: str
    timestamp: str

class FeedbackData(BaseModel):
    post_id: str
    decision: str
    spam_score: Optional[float] = None
    mod_id: Optional[str] = None
    timestamp_modaction: Optional[str] = None
    title: Optional[str] = ''
    author: Optional[str] = ''
    body: Optional[str] = ''
    timestamp_post: Optional[str] = ''

def build_features(data: PostData):
    full_text = (data.title + " " + data.body).strip()

    text_length = len(full_text)
    link_count = full_text.count('http')
    username_num_count = sum(c.isdigit() for c in data.author)
    repeated_punct = len(re.findall(r'[!?]{2,}', full_text))
    all_caps_count = sum(1 for word in full_text.split() if word.isupper() and len(word) > 1)
    caps_ratio = all_caps_count / max(text_length, 1)
    word_count = len(full_text.split())
    avg_word_length = text_length / max(word_count, 1)
    username_length = len(data.author)
    username_underscore = data.author.count('_')

    try:
        clean_timestamp = data.timestamp[:19]
        dt_obj = datetime.fromisoformat(clean_timestamp)
        hour_of_day = dt_obj.hour
    except Exception:
        hour_of_day = 12

    return pd.DataFrame([{
        'text': full_text,
        'text_length': text_length,
        'link_count': link_count,
        'username_num_count': username_num_count,
        'repeated_punct': repeated_punct,
        'caps_ratio': caps_ratio,
        'hour_of_day': hour_of_day,
        'word_count': word_count,
        'avg_word_length': avg_word_length,
        'username_length': username_length,
        'username_underscore': username_underscore
    }])

def check_finetuning():
    try:
        conn = get_db()
        count = conn.execute("SELECT COUNT(*) FROM mod_actions WHERE decision IN ('approve', 'remove')").fetchone()[0]
        conn.close()

        if count > 0 and count % MIN_DECISIONS == 0:
            print(f"{count} decisions reached. Running finetuning...")
            run_finetune()
    except Exception as e:
        print(f"Finetuning error: {e}")

@app.post("/predict")
def predict_spam(data: PostData):
    df_input = build_features(data)

    if model:
        probabilities = model.predict_proba(df_input)[0]
        spam_score = float(probabilities[1])
    else:
        spam_score = 0.67

    print(f"{data.author} -> score: {spam_score:.2f}")
    return {"spam_score": spam_score}


@app.post("/feedback")
def receive_feedback(data: FeedbackData, background_tasks: BackgroundTasks):
    conn = get_db()
    now = datetime.utcnow().isoformat()

    # upsert post data - insert or update if already exists
    # captured_at was only for debug purposes, but figured i'd keep it anyway
    conn.execute("""
        INSERT INTO posts (fullname, title, author, body, timestamp_post, spam_score, captured_at)
        VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(fullname) DO UPDATE SET
            title          = excluded.title,
            author         = excluded.author,
            body           = excluded.body,
            timestamp_post = excluded.timestamp_post,
            spam_score     = excluded.spam_score,
            captured_at    = excluded.captured_at
    """, (
        data.post_id,
        data.title,
        data.author,
        data.body,
        data.timestamp_post,
        data.spam_score,
        now
    ))

    # always inserting a new mod action row because multiple mods can act on the same post
    conn.execute("""
        INSERT INTO mod_actions (fullname, mod_id, decision, timestamp_modaction)
        VALUES (?, ?, ?, ?)
    """, (
        data.post_id,
        data.mod_id,
        data.decision,
        data.timestamp_modaction or now
    ))

    conn.commit()
    conn.close()

    print(f"[feedback] {data.post_id} -> {data.decision} by {data.mod_id}")
    background_tasks.add_task(check_finetuning)
    return {"status": "ok"}

# gets incremented every checkpoint
model_version = 0

@app.get("/version")
def get_version():
    return {"version": model_version}

def watch_checkpoints():
    global model, model_version
    os.makedirs(CHECKPOINT_DIR, exist_ok=True)
    last_checkpoint = None

    while True:
        try:
            files = [f for f in os.listdir(CHECKPOINT_DIR) if f.endswith('.pkl')]
            if files:
                latest = max(files)
                if latest != last_checkpoint:
                    path = os.path.join(CHECKPOINT_DIR, latest)
                    model = joblib.load(path)
                    last_checkpoint = latest
                    model_version += 1
                    print(f"[watcher] Loaded new checkpoint: {latest} (version {model_version})")
        except Exception as e:
            print(f"[watcher] Error: {e}")
        time.sleep(WATCHER_INTERVAL)

watcher_thread = threading.Thread(target=watch_checkpoints, daemon=True)
watcher_thread.start()