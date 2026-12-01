import Case        from '../models/Case.js'
import { Op }      from 'sequelize'
import sequelize   from '../config/database.js'
import Comment     from '../models/Comment.js'
import Client      from '../models/Client.js'
import User        from '../models/User.js'
import Movimiento  from '../models/Movimiento.js'
import ChatMensaje from '../models/ChatMensaje.js'
import { notifyNewCaseComment, notifyMovimientoProcesal, notifyNuevoCasoAsignado } from '../services/emailService.js'
import { notifyUsers, notifyClientes, notifyAdmins } from '../services/notificationService.js'
import { logAction, ACTIONS } from '../services/auditLogger.js'

// Los <input type="date"> y <select> vacíos llegan como '' — MySQL los rechaza
// en columnas DATE/INT ("Incorrect date value: 'Invalid date'"). Se guardan como NULL.
// undefined se respeta para no borrar campos en updates parciales.
const blankToNull = (v) => (v === '' ? null : v)

// Siguiente folio del año: parte del folio más alto existente (incluye casos en
// papelera), no del conteo — el conteo baja con soft-delete/purga y repetía folios.
const siguienteFolio = async (t) => {
  const year   = new Date().getFullYear()
  const prefix = `EXP-${year}-`
  const ultimo = await Case.findOne({
    where:       { folio: { [Op.like]: `${prefix}%` } },
    order:       [['folio', 'DESC']],
    paranoid:    false,
    transaction: t,
    lock:        t.LOCK.UPDATE,
  })
  const n = ultimo ? (parseInt(ultimo.folio.slice(prefix.length), 10) || 0) : 0
  return `${prefix}${String(n + 1).padStart(4, '0')}`
}

// GET /api/casos
export const getCasos = async (req, res) => {
  try {
    const { search = '', tipo = '', estado = '', page = 1, limit = 10 } = req.query
    const safeLimit = Math.min(Math.max(parseInt(limit) || 10, 1), 100)
    const offset = (parseInt(page) - 1) * safeLimit

    const where = {}
    if (search) {
      where[Op.or] = [
        { folio:   { [Op.like]: `%${search}%` } },
        { asunto:  { [Op.like]: `%${search}%` } },
      ]
    }
    if (tipo)   where.tipo   = { [Op.like]: tipo }
    if (estado) where.estado = estado

    const [{ count, rows }, statsRows] = await Promise.all([
      Case.findAndCountAll({
        where,
        limit:  safeLimit,
        offset,
        order:  [['fecha_apertura', 'DESC']],
      }),
      Case.findAll({
        attributes: ['estado', [sequelize.fn('COUNT', sequelize.col('id_caso')), 'total']],
        group: ['estado'],
        raw: true,
      }),
    ])

    const statsPorEstado = {}
    statsRows.forEach(r => { statsPorEstado[r.estado] = parseInt(r.total) })

    res.json({
      casos:          rows,
      total:          count,
      pagina:         parseInt(page),
      totalPaginas:   Math.ceil(count / limit),
      statsPorEstado,
    })
  } catch (error) {
    console.error('Error al obtener casos:', error.message)
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}

// GET /api/casos/:id
export const getCasoById = async (req, res) => {
  try {
    const caso = await Case.findByPk(req.params.id)
    if (!caso) return res.status(404).json({ message: 'Caso no encontrado' })

    // Buscar cliente vinculado
    let cliente = null
    if (caso.id_cliente) {
      const Client = (await import('../models/Client.js')).default
      cliente = await Client.findByPk(caso.id_cliente)
    }

    // Buscar citas vinculadas
    const Appointment = (await import('../models/Appointment.js')).default
    const citas = await Appointment.findAll({
      where: { id_caso: caso.id_caso },
      order: [['fecha', 'ASC']],
    })

    res.json({ caso, cliente, citas })
  } catch (error) {
    console.error('Error al obtener caso:', error.message)
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}


// POST /api/casos
export const createCaso = async (req, res) => {
  try {
    const {
      asunto, tipo, estado, descripcion, id_cliente, id_abogado,
      juzgado, exp_externo, contraparte, fecha_apertura, fecha_limite, notas
    } = req.body

    if (!asunto || !tipo || !fecha_apertura) {
      return res.status(400).json({ message: 'Asunto, tipo y fecha de apertura son requeridos' })
    }

    // Generar folio único con transacción para evitar duplicados bajo concurrencia
    const caso = await sequelize.transaction(async (t) => {
      const folio = await siguienteFolio(t)
      return Case.create({
        folio, asunto, tipo, estado: estado || 'activo', descripcion,
        id_cliente:   blankToNull(id_cliente),
        id_abogado:   blankToNull(id_abogado),
        juzgado, exp_externo, contraparte,
        fecha_apertura,
        fecha_limite: blankToNull(fecha_limite),
        notas,
      }, { transaction: t })
    })

    res.status(201).json({ message: 'Caso creado exitosamente', caso })

    // SSE: notificar al cliente en tiempo real
    if (caso.id_cliente) {
      notifyClientes([caso.id_cliente], {
        tipo:   'caso:asignado',
        titulo: 'Nuevo caso asignado',
        mensaje: `Folio ${caso.folio} — ${caso.asunto}`,
        link:   '/cliente/mis-casos',
        icono:  'FolderOpen',
        color:  '#93BBFC',
      })
    }

    // Notificar al cliente — fire-and-forget
    if (caso.id_cliente) {
      Client.findByPk(caso.id_cliente).then(cliente => {
        if (cliente?.correo) {
          notifyNuevoCasoAsignado({
            toCliente:    cliente.correo,
            nombreCliente: cliente.nombre,
            folio:        caso.folio,
            asunto:       caso.asunto,
            tipo:         caso.tipo,
            fechaApertura: caso.fecha_apertura,
            baseUrl:      process.env.APP_URL || 'http://localhost:5173',
            idCaso:       caso.id_caso,
          }).catch(err => console.error('Error notificando caso asignado:', err.message))
        }
      }).catch(() => {})
    }
  } catch (error) {
    console.error('Error al crear caso:', error.message)
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}

// PUT /api/casos/:id
export const updateCaso = async (req, res) => {
  try {
    const caso = await Case.findByPk(req.params.id)
    if (!caso) return res.status(404).json({ message: 'Caso no encontrado' })

    const {
      asunto, tipo, estado, descripcion, id_cliente, id_abogado,
      juzgado, exp_externo, contraparte, fecha_apertura, fecha_limite, notas
    } = req.body

    await caso.update({
      asunto, tipo, estado, descripcion,
      id_cliente:   blankToNull(id_cliente),
      id_abogado:   blankToNull(id_abogado),
      juzgado, exp_externo, contraparte, fecha_apertura,
      fecha_limite: blankToNull(fecha_limite),
      notas
    })

    res.json({ message: 'Caso actualizado exitosamente', caso })

    // Notificar al cliente si se (re)asign&#243; — fire-and-forget
    if (caso.id_cliente) {
      Client.findByPk(caso.id_cliente).then(cliente => {
        if (cliente?.correo) {
          notifyNuevoCasoAsignado({
            toCliente:    cliente.correo,
            nombreCliente: cliente.nombre,
            folio:        caso.folio,
            asunto:       caso.asunto,
            tipo:         caso.tipo,
            fechaApertura: caso.fecha_apertura,
            baseUrl:      process.env.APP_URL || 'http://localhost:5173',
            idCaso:       caso.id_caso,
          }).catch(err => console.error('Error notificando caso actualizado:', err.message))
        }
      }).catch(() => {})
    }
  } catch (error) {
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}

// POST /api/casos/:id/comentarios
export const addComentario = async (req, res) => {
  try {
    const caso = await Case.findByPk(req.params.id)
    if (!caso) return res.status(404).json({ message: 'Caso no encontrado' })

    const { contenido } = req.body
    if (!contenido?.trim()) {
      return res.status(400).json({ message: 'El contenido del comentario es requerido' })
    }

    const comentario = await Comment.create({
      id_caso:    caso.id_caso,
      id_usuario: req.user.id,
      contenido:  contenido.trim(),
    })

    res.status(201).json({ message: 'Comentario agregado', comentario })

    // SSE: notificar en tiempo real
    const eventoComentario = {
      tipo:   'comentario:nuevo',
      titulo: 'Nuevo comentario en caso',
      mensaje: `${caso.folio} — ${contenido.trim().substring(0, 80)}`,
      link:   `/panel/casos/${caso.id_caso}`,
      icono:  'MessageSquare',
      color:  '#C4B5FD',
    }
    if (caso.id_cliente) notifyClientes([caso.id_cliente], eventoComentario)
    if (caso.id_abogado && caso.id_abogado !== req.user.id) {
      notifyUsers([caso.id_abogado], eventoComentario)
    }

    // Notificar a cliente y (si corresponde) al abogado — fire-and-forget
    Promise.all([
      caso.id_cliente ? Client.findByPk(caso.id_cliente) : null,
      caso.id_abogado ? User.findByPk(caso.id_abogado)   : null,
      User.findByPk(req.user.id),
    ]).then(([clienteData, abogadoData, autorData]) => {
      const recipients = []
      if (clienteData?.correo) recipients.push({ email: clienteData.correo, nombre: clienteData.nombre })
      if (abogadoData?.correo && abogadoData.id_usuario !== req.user.id) {
        recipients.push({ email: abogadoData.correo, nombre: abogadoData.nombre })
      }
      if (recipients.length > 0) {
        return notifyNewCaseComment({
          recipients,
          autorNombre:    autorData?.nombre || 'Sistema',
          folio:          caso.folio,
          asunto:         caso.asunto,
          comentarioPrev: contenido.trim(),
          baseUrl:        process.env.APP_URL || 'http://localhost:5173',
          idCaso:         caso.id_caso,
        })
      }
    }).catch(err => console.error('Error notificando comentario:', err.message))
  } catch (error) {
    console.error('Error al agregar comentario:', error.message)
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}

// GET /api/casos/:id/timeline
export const getCasoTimeline = async (req, res) => {
  try {
    const { id } = req.params
    const caso = await Case.findByPk(id)
    if (!caso) return res.status(404).json({ message: 'Caso no encontrado' })

    const [Document, Appointment] = await Promise.all([
      import('../models/Document.js').then(m => m.default),
      import('../models/Appointment.js').then(m => m.default),
    ])

    const [documentos, citas, comentarios, movimientos] = await Promise.all([
      Document.findAll({ where: { id_caso: id }, order: [['createdAt', 'ASC']] }),
      Appointment.findAll({ where: { id_caso: id }, order: [['fecha', 'ASC']] }),
      Comment.findAll({ where: { id_caso: id }, order: [['createdAt', 'ASC']] }),
      Movimiento.findAll({ where: { id_caso: id }, order: [['fecha_movimiento', 'ASC']] }),
    ])

    const events = []

    // Apertura del caso
    events.push({
      tipo: 'apertura',
      fecha: caso.fecha_apertura,
      descripcion: `Caso abierto — ${caso.asunto}`,
      icono: 'Scale',
      color: '#C9A84C',
    })

    documentos.forEach(doc => {
      events.push({
        tipo: 'documento',
        fecha: doc.createdAt,
        descripcion: doc.nombre_original || doc.nombre,
        icono: 'FileText',
        color: '#93BBFC',
      })
    })

    citas.forEach(cita => {
      events.push({
        tipo: 'cita',
        fecha: cita.fecha,
        descripcion: cita.motivo,
        icono: 'CalendarDays',
        color: '#86EFAC',
        meta: { hora: cita.hora, estado: cita.estado },
      })
    })

    comentarios.forEach(com => {
      events.push({
        tipo: 'comentario',
        fecha: com.createdAt,
        descripcion: com.contenido,
        icono: 'MessageSquare',
        color: '#C4B5FD',
      })
    })

    const MOVIMIENTO_ICONO = {
      auto:      'Gavel',
      sentencia: 'Scale',
      audiencia: 'Users',
      oficio:    'FileSignature',
      otro:      'Bell',
    }
    movimientos.forEach(mov => {
      events.push({
        tipo: 'movimiento',
        fecha: mov.fecha_movimiento,
        descripcion: mov.descripcion,
        icono: MOVIMIENTO_ICONO[mov.tipo] || 'Bell',
        color: '#FB923C',
        meta: { tipoMovimiento: mov.tipo },
      })
    })

    events.sort((a, b) => new Date(a.fecha) - new Date(b.fecha))

    res.json({ timeline: events })
  } catch (error) {
    console.error('Error al obtener timeline:', error.message)
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}

// DELETE /api/casos/:id — soft delete (paranoid:true marca deletedAt)
export const deleteCaso = async (req, res) => {
  try {
    const caso = await Case.findByPk(req.params.id)
    if (!caso) return res.status(404).json({ message: 'Caso no encontrado' })
    await caso.destroy()
    logAction(req, ACTIONS.DELETE_CASO, { resourceType: 'caso', resourceId: caso.id_caso, metadata: { folio: caso.folio } })
    res.json({ message: 'Caso eliminado exitosamente' })
  } catch (error) {
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}

// POST /api/casos/:id/restaurar — abogado restaura caso soft-deleted (F1.2)
export const restaurarCaso = async (req, res) => {
  try {
    const caso = await Case.findByPk(req.params.id, { paranoid: false })
    if (!caso) return res.status(404).json({ message: 'Caso no encontrado' })
    if (!caso.deletedAt) {
      return res.status(400).json({ message: 'El caso no está eliminado' })
    }
    await caso.restore()
    logAction(req, ACTIONS.RESTORE_CASO, { resourceType: 'caso', resourceId: caso.id_caso, metadata: { folio: caso.folio } })
    res.json({ message: 'Caso restaurado exitosamente', caso })
  } catch (error) {
    console.error('Error al restaurar caso:', error.message)
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}

// GET /api/casos/:id/movimientos — abogado/secretario/cliente
export const getMovimientos = async (req, res) => {
  try {
    const caso = await Case.findByPk(req.params.id)
    if (!caso) return res.status(404).json({ message: 'Caso no encontrado' })

    const movimientos = await Movimiento.findAll({
      where: { id_caso: req.params.id },
      order: [['fecha_movimiento', 'DESC']],
    })
    res.json({ movimientos })
  } catch (error) {
    console.error('Error al obtener movimientos:', error.message)
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}

// POST /api/casos/:id/movimientos — abogado/secretario
export const addMovimiento = async (req, res) => {
  try {
    const caso = await Case.findByPk(req.params.id)
    if (!caso) return res.status(404).json({ message: 'Caso no encontrado' })

    const { tipo, descripcion, fecha_movimiento } = req.body
    if (!tipo || !descripcion?.trim() || !fecha_movimiento) {
      return res.status(400).json({ message: 'Tipo, descripción y fecha son requeridos' })
    }

    const TIPOS_VALIDOS = ['auto', 'sentencia', 'audiencia', 'oficio', 'otro']
    if (!TIPOS_VALIDOS.includes(tipo)) {
      return res.status(400).json({ message: 'Tipo de movimiento no válido' })
    }

    const movimiento = await Movimiento.create({
      id_caso:          caso.id_caso,
      tipo,
      descripcion:      descripcion.trim(),
      fecha_movimiento,
    })

    // Notificar al cliente — fire-and-forget
    if (caso.id_cliente) {
      Client.findByPk(caso.id_cliente).then(cliente => {
        if (cliente?.correo) {
          notifyMovimientoProcesal({
            toCliente:       cliente.correo,
            nombreCliente:   cliente.nombre,
            folio:           caso.folio,
            asunto:          caso.asunto,
            tipo,
            descripcion:     descripcion.trim(),
            fechaMovimiento: fecha_movimiento,
          }).catch(err => console.error('Error notificando movimiento:', err.message))
        }
      }).catch(() => {})
    }

    res.status(201).json({ message: 'Movimiento registrado', movimiento })

    // SSE: notificar al cliente en tiempo real
    if (caso.id_cliente) {
      notifyClientes([caso.id_cliente], {
        tipo:   'movimiento:registrado',
        titulo: 'Nuevo movimiento procesal',
        mensaje: `${caso.folio} — ${descripcion.trim().substring(0, 80)}`,
        link:   '/cliente/mis-casos',
        icono:  'Gavel',
        color:  '#FB923C',
      })
    }
  } catch (error) {
    console.error('Error al registrar movimiento:', error.message)
    res.status(500).json({ message: 'Error interno del servidor' })
  }
}

// GET /api/casos/:id/chat-history — todos los roles autenticados con acceso al caso
export const getChatHistory = async (req, res) => {
  try {
    const { id } = req.params

    const caso = await Case.findByPk(id)
    if (!caso) return res.status(404).json({ message: 'Caso no encontrado' })

    const mensajes = await ChatMensaje.findAll({
      where:  { id_caso: id, id_usuario: req.user.id },
      order:  [['createdAt', 'ASC']],
    })

    res.json({ mensajes })
  } catch (err) {
    console.error('getChatHistory error:', err.message)
    res.status(500).json({ message: 'Error al obtener historial' })
  }
}

// POST /api/casos/:id/chat — abogado/secretario/cliente
export const chatCaso = async (req, res) => {
  if (!process.env.GROQ_API_KEY) {
    return res.status(501).json({ message: 'IA no configurada' })
  }
  try {
    const { id }       = req.params
    const { pregunta, historial = [] } = req.body

    if (!pregunta?.trim()) return res.status(400).json({ message: 'La pregunta es requerida' })

    const caso = await Case.findByPk(id)
    if (!caso)  return res.status(404).json({ message: 'Caso no encontrado' })

    const Document = (await import('../models/Document.js')).default
    const [movimientos, documentos, casosReferencia, userRecord] = await Promise.all([
      Movimiento.findAll({ where: { id_caso: id }, order: [['fecha_movimiento','DESC']], limit: 10 }),
      Document.findAll({ where: { id_caso: id }, limit: 20 }),
      // Casos cerrados del mismo tipo → "Biblioteca del Despacho"
      Case.findAll({
        where: { tipo: caso.tipo, estado: 'cerrado', id_caso: { [Op.ne]: id } },
        attributes: ['folio', 'asunto', 'reporte_ia'],
        order: [['updatedAt', 'DESC']],
        limit: 3,
      }),
      User.findByPk(req.user.id, { attributes: ['nombre'] }),
    ])

    const userName = userRecord?.nombre || 'Abogado'

    // Solo los últimos 10 mensajes se envían a Groq (control de tokens)
    const historialReciente = historial.slice(-10)

    const { chatConCaso } = await import('../services/aiService.js')
    const respuesta = await chatConCaso({ caso, movimientos, documentos, historial: historialReciente, pregunta: pregunta.trim(), casosReferencia, userName, uid: `user:${req.user?.id || 'anon'}` })

    // Persistir user + assistant en BD (fire-and-forget, no bloquea la respuesta)
    ChatMensaje.bulkCreate([
      { id_caso: id, id_usuario: req.user.id, role: 'user',      content: pregunta.trim() },
      { id_caso: id, id_usuario: req.user.id, role: 'assistant', content: respuesta },
    ]).catch(err => console.error('chatCaso persist error:', err.message))

    res.json({ respuesta })
  } catch (err) {
    console.error('chatCaso error:', err.message)
    res.status(500).json({ message: 'Error al procesar la consulta IA' })
  }
}