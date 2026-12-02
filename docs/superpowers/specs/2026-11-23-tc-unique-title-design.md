# Judul Test Case unik per module — design (small change)

## Intent
Judul Test Case (kolom `Test Case`) tidak boleh sama dalam satu module. Sekarang cek duplikat pakai Module + Scenario + Test Case sekaligus, jadi judul sama dengan Scenario beda tetap lolos dan data jadi dobel.

## Aturan
- Lingkup: per module, dalam file test case yang sama. Module beda boleh judul sama.
- Pembandingan: abaikan huruf besar/kecil dan spasi berlebih (sama seperti `TC_IMPORT.dupKey` sekarang).
- Test Case kosong: fallback ke Module + Scenario (cara lama tanpa testCase), supaya baris-baris tanpa judul tidak saling dianggap duplikat.

## Perilaku
1. **Import — judul sudah ada di aplikasi** (module sama): tidak ditambah; hasil testing (Status / Actual Result / Evidence) tetap memperbarui test case lama (`applyImportedResults`, tidak berubah).
2. **Import — judul dobel di dalam file upload** (module sama): baris pertama masuk, baris berikutnya ditolak, dihitung `failed`, pesan error di dialog hasil import, contoh: `Sheet "Dashboard Nurse" baris 7: judul Test Case sama dengan baris 3`.
3. **Form tambah/edit manual**: tolak simpan jika judul sudah dipakai test case lain di module yang sama (file sama), tampilkan error. Edit test case itu sendiri tanpa ganti judul tetap boleh.

## Approaches
- **A. Tolak baris dobel saja** — dipilih. Baris lain tetap masuk; pakai jalur `errors`/`failed` yang sudah ada.
- B. Tolak seluruh file jika ada satu dobel — tidak dipilih: satu salah ketik menahan semua baris.

## Tidak termasuk
- Data lama yang sudah dobel tidak dibersihkan/diubah otomatis.
- Cek duplikat Bug Report import (`dupKey(b, DUP)` dengan field sendiri) tidak berubah.

## Untuk builder
- Ubah key default `TC_IMPORT.dupKey` (`qa-app/js/utils.js:550`) jadi module + testCase (fallback scenario bila testCase kosong); pastikan pemanggil Bug Report yang kirim field sendiri tidak terpengaruh.
- Pisahkan dobel-dalam-file (ditolak) dari dobel-dengan-data-lama (update hasil) di `splitDuplicates` / `importFile`.
- Update `qa-app/test/tcimport.check.js` sesuai key baru.
