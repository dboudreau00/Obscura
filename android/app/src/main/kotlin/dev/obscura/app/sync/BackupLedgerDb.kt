package dev.obscura.app.sync

import android.content.ContentValues
import android.content.Context
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import androidx.core.database.sqlite.transaction
import dev.obscura.crypto.BackupLedger
import dev.obscura.crypto.FailedItem

/**
 * Which photos are in which vault.
 *
 * Kept by the app and not in the vault, because the number of waiting photos is shown while that is locked. It holds
 * the numbers the phone's media index gave the photos, and no names. Losing it costs nothing but time: a photo that is
 * in the vault already is recognized there.
 */
class BackupLedgerDb(context: Context) : SQLiteOpenHelper(context, "backup.db", null, 1) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE stored (vault TEXT NOT NULL, item TEXT NOT NULL, located INTEGER NOT NULL, " +
                "again INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (vault, item)) WITHOUT ROWID",
        )
        db.execSQL(
            "CREATE TABLE failed (vault TEXT NOT NULL, item TEXT NOT NULL, reason TEXT NOT NULL, " +
                "tries INTEGER NOT NULL, PRIMARY KEY (vault, item)) WITHOUT ROWID",
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    fun of(vaultId: String) = Ledger(vaultId)

    inner class Ledger internal constructor(private val vault: String) : BackupLedger {
        private fun keys(condition: String = ""): Set<String> =
            readableDatabase.rawQuery("SELECT item FROM stored WHERE vault = ? $condition", arrayOf(vault)).use { rows ->
                HashSet<String>(rows.count).apply { while (rows.moveToNext()) add(rows.getString(0)) }
            }

        override fun stored(): Set<String> = keys()

        fun count(): Int = DatabaseUtils.queryNumEntries(readableDatabase, "stored", "vault = ?", arrayOf(vault)).toInt()

        override fun toRepeat(): Set<String> = keys("AND again = 1")

        /** Stored, but without the place they were taken. */
        fun withoutLocation(): Set<String> = keys("AND located = 0")

        override fun failed(): Map<String, FailedItem> =
            readableDatabase.rawQuery("SELECT item, reason, tries FROM failed WHERE vault = ?", arrayOf(vault)).use { rows ->
                HashMap<String, FailedItem>().apply {
                    while (rows.moveToNext()) put(rows.getString(0), FailedItem(rows.getString(1), rows.getInt(2)))
                }
            }

        override fun recordStored(key: String, withLocation: Boolean) = writableDatabase.transaction {
            val row = ContentValues().apply {
                put("vault", vault)
                put("item", key)
                put("located", withLocation)
                put("again", false)
            }
            insertWithOnConflict("stored", null, row, SQLiteDatabase.CONFLICT_REPLACE)
            delete("failed", "vault = ? AND item = ?", arrayOf(vault, key))
            Unit
        }

        override fun recordFailure(key: String, reason: String) = writableDatabase.transaction {
            execSQL("INSERT OR IGNORE INTO failed (vault, item, reason, tries) VALUES (?, ?, '', 0)", arrayOf(vault, key))
            execSQL("UPDATE failed SET reason = ?, tries = tries + 1 WHERE vault = ? AND item = ?", arrayOf(reason, vault, key))
        }

        /** Have everything that lacks its location stored once more. */
        fun repeatWithoutLocation() = writableDatabase.execSQL("UPDATE stored SET again = 1 WHERE vault = ? AND located = 0", arrayOf(vault))
    }
}
