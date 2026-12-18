import sqlite3
import pandas as pd
import numpy as np
import joblib
from datetime import datetime, timezone
from dotenv import load_dotenv
import os
from sklearn.ensemble import ExtraTreesClassifier

load_dotenv()

_SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(_SERVER_DIR, "modqueue.db")
MODEL_PATH = os.path.join(_SERVER_DIR, "model.pkl")
CHECKPOINT_DIR = os.path.join(_SERVER_DIR, "checkpoints")
MIN_DECISIONS = int(os.getenv("MIN_DECISIONS", "25"))

os.makedirs(CHECKPOINT_DIR, exist_ok=True)


def load_feedback_data():
    conn = sqlite3.connect(DB_PATH)
    df = pd.read_sql_query("""
        SELECT 
            p.fullname, p.title, p.author, p.body,
            p.timestamp_post, a.decision, a.timestamp_modaction
        FROM mod_actions a
        JOIN posts p ON a.fullname = p.fullname
        WHERE a.decision IN ('approve', 'remove')
        AND p.body IS NOT NULL AND p.body != ''
        ORDER BY a.timestamp_modaction DESC
    """, conn)
    conn.close()
    return df

def load_modlog_data():
    modlog_path = os.path.join(_SERVER_DIR, "..", "modlog.csv")
    if not os.path.exists(modlog_path):
        print("[finetuning] Modlog file not found, skipping.")
        return None

    df = pd.read_csv(modlog_path)
    df = df.rename(columns={
        'text': 'body',
        'label': 'mod_label',
        'timestamp': 'timestamp_post'
    })
    df['label'] = df['mod_label'].map({-1: 1, 1: 0})
    df['author'] = df['mod_username'].fillna('unknown')
    df['timestamp_post'] = pd.to_datetime(
        df['timestamp_post'], unit='s', errors='coerce'
    ).dt.strftime('%Y-%m-%dT%H:%M:%S')
    df['text'] = (df['target_title'].fillna('') + ' ' + df['body'].fillna('')).str.strip()
    return df

def engineer_features(df, text_col='text', author_col='author',
                      ts_col='timestamp_post', label_col='label'):
    df = df.copy()
    df[text_col] = df[text_col].fillna('')

    df['text_length']         = df[text_col].str.len()
    df['link_count']          = df[text_col].str.count('http')
    df['username_num_count']  = df[author_col].str.count(r'\d').fillna(0)
    df['repeated_punct']      = df[text_col].str.count(r'[!?]{2,}').fillna(0)
    df['all_caps_count']      = df[text_col].apply(
        lambda x: sum(1 for w in str(x).split() if w.isupper() and len(w) > 1)
    )
    df['caps_ratio']          = df['all_caps_count'] / df['text_length'].clip(lower=1)
    df['word_count']          = df[text_col].apply(lambda x: len(str(x).split()))
    df['avg_word_length']     = df['text_length'] / df['word_count'].clip(lower=1)
    df['username_length']     = df[author_col].str.len().fillna(0)
    df['username_underscore'] = df[author_col].str.count('_').fillna(0)
    df['hour_of_day']         = pd.to_datetime(
        df[ts_col], errors='coerce'
    ).dt.hour.fillna(12)

    feature_cols = [
        'text', 'text_length', 'link_count', 'username_num_count',
        'username_underscore', 'repeated_punct', 'caps_ratio', 'hour_of_day',
        'word_count', 'avg_word_length', 'username_length'
    ]
    X = df[feature_cols].copy()
    X['text'] = df[text_col]
    y = df[label_col]
    return X, y

def run_finetune():
    df_feedback = load_feedback_data()
    feedback_len = len(df_feedback) if not df_feedback.empty else 0

    df_modlog = load_modlog_data() if feedback_len < MIN_DECISIONS else None
    modlog_len = len(df_modlog) if df_modlog is not None else 0
    total_new = feedback_len + modlog_len

    if total_new < MIN_DECISIONS:
        print(f"[finetuning] Not enough decisions ({total_new}/{MIN_DECISIONS}).")
        return

    print(f"[finetuning] Found {feedback_len} DB decisions and {modlog_len} CSV modlog entries.")

    dfs_X, dfs_y = [], []

    if not df_feedback.empty:
        df_feedback['label'] = df_feedback['decision'].map({'remove': 1, 'approve': 0})
        df_feedback['text'] = (
            df_feedback['title'].fillna('') + ' ' + df_feedback['body'].fillna('')
        ).str.strip()
        X_fb, y_fb = engineer_features(df_feedback)
        dfs_X.append(X_fb)
        dfs_y.append(y_fb)

    if df_modlog is not None and not df_modlog.empty:
        X_ml, y_ml = engineer_features(df_modlog)
        dfs_X.append(X_ml)
        dfs_y.append(y_ml)

    X_combined = pd.concat(dfs_X, ignore_index=True)
    y_combined = pd.concat(dfs_y, ignore_index=True)

    # anchor injection
    if len(y_combined.unique()) < 2:
        print("[finetuning] Monoclass batch detected. Injecting anchors...")
        anchor_X = pd.DataFrame([{
            'text': 'normal regular good post thanks',
            'text_length': 31, 'link_count': 0, 'username_num_count': 0,
            'username_underscore': 0, 'repeated_punct': 0, 'caps_ratio': 0.0,
            'hour_of_day': 12, 'word_count': 5, 'avg_word_length': 6.2,
            'username_length': 8
        }, {
            'text': 'a',
            'text_length': 1, 'link_count': 0, 'username_num_count': 3,
            'username_underscore': 1, 'repeated_punct': 0, 'caps_ratio': 0.0,
            'hour_of_day': 3, 'word_count': 1, 'avg_word_length': 1.0,
            'username_length': 10
        }])
        anchor_y = pd.Series([0, 1])
        X_combined = pd.concat([X_combined, anchor_X], ignore_index=True)
        y_combined = pd.concat([y_combined, anchor_y], ignore_index=True)

    print("[finetuning] Loading global model...")
    pipeline = joblib.load(MODEL_PATH)
    preprocessor = pipeline.named_steps['preprocessor']
    global_clf = pipeline.named_steps['classifier']

    print("[finetuning] Transforming local features...")
    X_transformed = preprocessor.transform(X_combined)

    N_NEW_TREES = 17
    CORE_TREES = 50 - N_NEW_TREES

    print(f"[finetuning] Training {N_NEW_TREES} local ExtraTrees...")

    # ExtraTrees
    local_clf = ExtraTreesClassifier(
        n_estimators=N_NEW_TREES,
        max_depth=getattr(global_clf, 'max_depth', None),
        class_weight='balanced',
        random_state=42,
        n_jobs=1
    )
    local_clf.fit(X_transformed, y_combined)

    # the last N_NEW_TREES get substituted with the local ones every time
    global_clf.estimators_ = global_clf.estimators_[:CORE_TREES] + local_clf.estimators_
    global_clf.n_estimators = len(global_clf.estimators_)

    ts = datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')
    checkpoint_path = os.path.join(CHECKPOINT_DIR, f"model_{ts}.pkl")
    joblib.dump(pipeline, checkpoint_path)
    joblib.dump(pipeline, MODEL_PATH)
    print(f"[finetuning] Done. {N_NEW_TREES} local ExtraTrees added. Saved: {checkpoint_path}")

if __name__ == "__main__":
    run_finetune()