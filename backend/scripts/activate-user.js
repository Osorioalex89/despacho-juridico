/**
 * Activa un usuario que quedó con activo=false por verificación de correo pendiente.
 * Uso: node scripts/activate-user.js correo@ejemplo.com
 */
import dotenv from 'dotenv'
import { Sequelize } from 'sequelize'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: path.resolve(__dirname, '../.env') })

const sequelize = new Sequelize(
  process.env.DB_NAME,
  process.env.DB_USER,
  process.env.DB_PASSWORD,
  {
    host:    process.env.DB_HOST,
    port:    parseInt(process.env.DB_PORT || '3306'),
    dialect: 'mysql',
    logging: false,
  }
)

const correo = process.argv[2]
if (!correo) {
  console.error('Uso: node scripts/activate-user.js correo@ejemplo.com')
  process.exit(1)
}

try {
  await sequelize.authenticate()

  const [rows] = await sequelize.query(
    'SELECT id_usuario, nombre, correo, activo, estado, rol FROM usuarios WHERE correo = ?',
    { replacements: [correo] }
  )

  if (rows.length === 0) {
    console.error(`No se encontró ningún usuario con correo: ${correo}`)
    process.exit(1)
  }

  const user = rows[0]
  console.log('Usuario encontrado:')
  console.log(`  ID:     ${user.id_usuario}`)
  console.log(`  Nombre: ${user.nombre}`)
  console.log(`  Correo: ${user.correo}`)
  console.log(`  Activo: ${user.activo}`)
  console.log(`  Estado: ${user.estado}`)
  console.log(`  Rol:    ${user.rol}`)

  if (user.activo) {
    console.log('\n✓ El usuario ya está activo. No se requiere cambio.')
    process.exit(0)
  }

  await sequelize.query(
    'UPDATE usuarios SET activo = true, verification_token = NULL WHERE correo = ?',
    { replacements: [correo] }
  )

  console.log('\n✓ Usuario activado correctamente. Ya puede iniciar sesión.')
} catch (err) {
  console.error('Error:', err.message)
  process.exit(1)
} finally {
  await sequelize.close()
}
