// npm run load [file.csv]: replaces all data in the system with the rows of a CSV file.
import { CSV_FILE, Store } from './store.ts'

const file = process.argv[2] ?? CSV_FILE
console.log(`Loaded ${new Store().load(file)} customers from ${file}`)
