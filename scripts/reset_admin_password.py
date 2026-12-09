#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
إعادة تعيين كلمة مرور حساب الادمن — نسخة محمولة (Windows / Linux / Mac).

ميزات:
- يكتشف ملف قاعدة البيانات تلقائياً (من .env أو مسار نسبي لجذر المشروع).
- يفحص بنية جدول المستخدمين ويتكيّف مع أسماء الأعمدة المختلفة
  (username / email / login — password / hashedPassword — role / roleId ...).
- يعمل من أي مجلد مشروع دون تعديل يدوي للمسار.

الاستخدام:
  python scripts/reset_admin_password.py [كلمة_المرور_الجديدة]

إذا لم تُمرّر كلمة المرور، تُستخدم القيمة الافتراضية المؤقتة: Admin@123
"""

import sqlite3
import sys
import os
from datetime import datetime, timezone

DEFAULT_PASSWORD = "Admin@123"


def find_db_path():
    """يعثر على ملف قاعدة البيانات تلقائياً."""
    script_dir = os.path.dirname(os.path.abspath(__file__))
    project_root = os.path.dirname(script_dir)  # الأب لمجلد scripts/

    candidates = []

    # 1) من ملف .env (DATABASE_URL=file:...)
    env_path = os.path.join(project_root, ".env")
    if os.path.exists(env_path):
        try:
            with open(env_path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line.startswith("DATABASE_URL="):
                        val = line.split("=", 1)[1].strip().strip('"').strip("'")
                        if val.startswith("file:"):
                            val = val[5:]
                        if not os.path.isabs(val):
                            val = os.path.join(project_root, val)
                        candidates.append(val)
                        break
        except Exception:
            pass

    # 2) مسارات شائعة نسبية لجذر المشروع
    candidates.extend([
        os.path.join(project_root, "db", "custom.db"),
        os.path.join(project_root, "prisma", "custom.db"),
        os.path.join(project_root, "db", "dev.db"),
        os.path.join(project_root, "db", "app.db"),
    ])

    # 3) مسار نسبي للدليل الحالي (احتياط)
    candidates.append(os.path.join(os.getcwd(), "db", "custom.db"))

    for c in candidates:
        if os.path.exists(c) and os.path.getsize(c) > 0:
            return c, project_root

    return None, project_root


def find_user_table(cur):
    """يعثر على جدول المستخدمين مهما كان اسمه."""
    cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
    tables = [r[0] for r in cur.fetchall()]
    # مطابقة مباشرة لأسماء شائعة
    for t in tables:
        if t.lower() in ("user", "users", "appuser", "app_user", "account", "accounts"):
            return t
    # مطابقة جزئية (مع استبعاد جداول مثل UserMessage)
    for t in tables:
        tl = t.lower()
        if "user" in tl and "message" not in tl and "log" not in tl:
            return t
    return None


def get_columns(cur, table):
    cur.execute(f'PRAGMA table_info("{table}")')
    return [r[1] for r in cur.fetchall()]


def pick_column(cols, options):
    """يعيد أول عمود مطابق (بمقارنة غير حساسة لحالة الأحرف)."""
    for opt in options:
        for c in cols:
            if c.lower() == opt.lower():
                return c
    return None


def main():
    new_password = sys.argv[1].strip() if len(sys.argv) > 1 else DEFAULT_PASSWORD

    if not new_password or len(new_password) < 4:
        print("خطأ: كلمة المرور يجب أن تكون 4 أحرف على الأقل.")
        sys.exit(1)

    db_path, project_root = find_db_path()
    if not db_path:
        print("خطأ: تعذّر العثور على قاعدة البيانات.")
        print(f"   جذر المشروع المُكتشف: {project_root}")
        print("   تأكد من وجود ملف db/custom.db أو ضبط DATABASE_URL في .env")
        sys.exit(1)

    print(f"📂 قاعدة البيانات المُكتشفة: {db_path}")
    con = sqlite3.connect(db_path)
    cur = con.cursor()
    try:
        table = find_user_table(cur)
        if not table:
            print("خطأ: لم يتم العثور على جدول المستخدمين.")
            cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
            print("   الجداول الموجودة:", [r[0] for r in cur.fetchall()])
            sys.exit(1)

        cols = get_columns(cur, table)
        print(f"📋 الجدول: {table}")
        print(f"   الأعمدة: {cols}")

        id_col = pick_column(cols, ["id", "_id", "userId", "user_id"])
        username_col = pick_column(cols, ["username", "login", "email", "user", "loginName"])
        password_col = pick_column(cols, ["password", "pass", "hashedPassword", "passwordHash", "pwd"])
        name_col = pick_column(cols, ["name", "fullName", "displayName", "displayName"])
        role_col = pick_column(cols, ["role"])
        updated_col = pick_column(cols, ["updatedAt", "updated_at", "modifiedAt", "modified_at"])

        if not password_col:
            print("خطأ: تعذّر تحديد عمود كلمة المرور في الجدول.")
            sys.exit(1)
        if not id_col:
            print("خطأ: تعذّر تحديد عمود المعرّف (id).")
            sys.exit(1)

        # اعرض الأدوار الموجودة لتشخيص البنية
        if role_col:
            cur.execute(f'SELECT DISTINCT {role_col} FROM "{table}"')
            roles = [str(r[0]) for r in cur.fetchall()]
            print(f"   الأدوار الموجودة: {roles}")
            admin_roles = [r for r in roles if r and r.lower() in
                           ("director", "admin", "administrator", "superadmin", "super_admin", "مدير", "مدير عام")]
        else:
            admin_roles = []

        # ابحث عن حساب الادمن
        where_parts = []
        if role_col and admin_roles:
            role_list = ",".join(f"'{r.replace(chr(39), chr(39)*2)}'" for r in admin_roles)
            where_parts.append(f"{role_col} IN ({role_list})")
        if username_col:
            where_parts.append(f"LOWER({username_col}) = 'admin'")

        select_cols = [id_col]
        if username_col:
            select_cols.append(username_col)
        else:
            select_cols.append("NULL")
        select_cols.append(name_col or "NULL")
        select_cols.append(role_col or "NULL")

        targets = []
        if where_parts:
            q = f'SELECT {", ".join(select_cols)} FROM "{table}" WHERE {" OR ".join(where_parts)}'
            cur.execute(q)
            targets = cur.fetchall()

        if not targets:
            print("\n⚠️  لم يُعثر على ادمن محدد. سأعرض كل المستخدمين:")
            cur.execute(f'SELECT {", ".join(select_cols)} FROM "{table}"')
            for r in cur.fetchall():
                print(f"   - id={r[0]} | user={r[1]} | name={r[2]} | role={r[3]}")
            # حدّث أول مستخدم كملاذ أخير
            cur.execute(f'SELECT {", ".join(select_cols)} FROM "{table}" LIMIT 1')
            targets = cur.fetchall()
            if not targets:
                print("خطأ: لا يوجد أي مستخدم في الجدول.")
                sys.exit(1)

        print("\nالحسابات التي سيتم تحديثها:")
        for t in targets:
            print(f"  - id={t[0]} | user={t[1]} | name={t[2]} | role={t[3]}")

        now_iso = datetime.now(timezone.utc).isoformat()
        for t in targets:
            if updated_col:
                cur.execute(
                    f'UPDATE "{table}" SET {password_col} = ?, {updated_col} = ? WHERE {id_col} = ?',
                    (new_password, now_iso, t[0]),
                )
            else:
                cur.execute(
                    f'UPDATE "{table}" SET {password_col} = ? WHERE {id_col} = ?',
                    (new_password, t[0]),
                )
        con.commit()

        print()
        print("✅ تم إعادة تعيين كلمة المرور بنجاح.")
        if username_col:
            print(f"   اسم المستخدم: {targets[0][1]}")
        print(f"   كلمة المرور الجديدة: {new_password}")
        print()
        print("⚠️  غيّر كلمة المرور فور دخولك من «إدارة الحسابات».")
        print("⚠️  كلمات المرور في هذا النظام مخزّنة بنص صريح — يُنصح بمراجعة الأمان لاحقاً.")
    except Exception as e:
        con.rollback()
        print(f"خطأ أثناء التحديث: {e}")
        sys.exit(1)
    finally:
        con.close()


if __name__ == "__main__":
    main()
